import { afterEach, expect, it, vi } from 'vitest';
import {
  HarnessHost,
  ModuleResolver,
  createDecisionProviderPlugin,
  TOOL_EXECUTION_DECISION,
  reviewToolExecution
} from '@keeco/harness';
import { newEntityId } from '@keeco/ids';
import { GovernedLlmAdapter, HarnessBootstrap } from '@keeco/execution-plane';
import { SessionId } from '@keeco/harness/runtime/session';
import { LlmAdapter } from '@keeco/harness/runtime/models';
import { TOOL_RUNTIME_SCHEDULER } from '@keeco/harness/runtime/tools';
import {
  createUserMessage,
  type GenerateOptions,
  type StreamChunk
} from '@keeco/harness/runtime/types';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import type { ModelGenerateRequest, ModelResponse, RunRecord } from '@keeco/agent-runtime';
import { permissionControl } from './helpers/permission-policy.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of close.splice(0).reverse()) await dispose();
});

it('keeps default, installation and candidate execution independent of disabled decision plugins', async () => {
  const owner = { role: 'api' as const, ownerId: newEntityId() };
  const bootstrap = new HarnessBootstrap(owner);
  await bootstrap.setSystemOneEnabled(false);
  close.push(() => bootstrap.close());
  const provider = { id: 'test.provider', version: '1', kind: 'rule' as const, evaluate: vi.fn() };
  bootstrap.registerDecisionProvider(provider);
  const apply = vi.fn();
  const request = {
    ...owner,
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' }),
    spec: {
      decision: true,
      decisionPlugins: [{ name: 'optional-review', apply }],
      hostServices: [createDecisionProviderPlugin(provider)]
    }
  };
  const installation = { ...request, installationId: newEntityId() };
  const generations = [
    await bootstrap.mount(request),
    await bootstrap.mount(installation),
    await bootstrap.mountCandidate({ ...installation, candidateId: newEntityId() })
  ];
  for (const generation of generations) {
    expect(generation.hasService('decision')).toBe(false);
    expect(generation.hasService('agentLoop')).toBe(true);
    expect(generation.healthIssues()).toEqual([]);
  }
  expect(apply).not.toHaveBeenCalled();
  expect(provider.evaluate).not.toHaveBeenCalled();
  const loops = generations.map((g) => g.internalContext().agentLoop);
  for (const enabled of [true, false, true]) {
    await bootstrap.setSystemOneEnabled(enabled);
    for (const [index, generation] of generations.entries()) {
      expect(generation.hasService('decision')).toBe(enabled);
      expect(generation.internalContext().agentLoop).toBe(loops[index]);
      expect(generation.healthIssues()).toEqual([]);
    }
  }
  expect(apply).toHaveBeenCalledTimes(6);
});

it('isolates a failed decision contribution without losing the execution plugin', async () => {
  const host = new HarnessHost();
  close.push(() => host.close());
  const apply = vi.fn(() => {
    throw new Error('reviewer unavailable');
  });
  const generation = await host.prepare({
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' }),
    decisionPlugins: [{ name: 'unavailable-review', apply }]
  });
  expect(apply).toHaveBeenCalledOnce();
  expect(generation.healthIssues()).toEqual([]);
  expect(generation.hasService('agentLoop')).toBe(true);
  expect(generation.hasService('decision')).toBe(true);
});

async function fixture() {
  const host = new HarnessHost();
  close.push(() => host.close());
  const generation = await host.prepare({
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' })
  });
  const ctx = generation.internalContext();
  const handle = await ctx.agents.create({
    sessionId: SessionId(newEntityId()),
    agentOptions: { provider: 'fixture', model: 'current' }
  });
  close.push(() => handle.dispose());
  return { ctx, agent: handle.agent };
}
class ReviewAdapter extends LlmAdapter {
  requests: GenerateOptions[] = [];
  constructor(private readonly answer: string) {
    super();
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: this.answer };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.answer } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
const invocation = {
  callId: 'find-controller',
  authorityDigest: 'authority-1',
  approvalRevision: 1,
  facts: {
    task: 'Continue compiling this project',
    tool: 'workspace.files.glob',
    arguments: { pattern: '**/*Controller.java' }
  }
};

it('reviews each exact invocation with the current model by default', async () => {
  const { ctx, agent } = await fixture();
  const adapter = new ReviewAdapter('{"choice":"allow","reason":"Necessary project discovery."}');
  ctx.llm.registerAdapter(['fixture'], adapter);
  const first = await reviewToolExecution(agent, invocation, new AbortController().signal);
  expect(first).toMatchObject({ choice: 'allow' });
  expect(adapter.requests).toHaveLength(1);
  expect(adapter.requests[0]).toMatchObject({ provider: 'fixture', model: 'current', tools: [] });
  expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('Controller.java');
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toEqual(first);
  expect(adapter.requests).toHaveLength(1);
  expect(ctx.decision.records(agent.session)[0]?.applied?.choice).toBe('allow');
  await reviewToolExecution(
    agent,
    { ...invocation, approvalRevision: 2 },
    new AbortController().signal
  );
  expect(adapter.requests).toHaveLength(2);
});

it('uses a configured provider and preserves its decision rather than silently falling back', async () => {
  const { ctx, agent } = await fixture();
  const evaluate = vi.fn(async () => ({
    status: 'resolved' as const,
    choice: 'deny',
    rationale: 'Explicitly excluded.'
  }));
  ctx.decision.registerProvider({ id: 'specialized', version: '1', kind: 'specialized', evaluate });
  ctx.decision.configure(TOOL_EXECUTION_DECISION, {
    version: '2',
    provider: { id: 'specialized', version: '1' },
    mode: 'enforce',
    timeoutMs: 500
  });
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'deny'
  });
  expect(evaluate).toHaveBeenCalledOnce();
});

it('reports the actual timeout instead of a risk verdict', async () => {
  const { ctx, agent } = await fixture();
  ctx.decision.registerProvider({
    id: 'timeout',
    version: '1',
    kind: 'specialized',
    evaluate: async ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  });
  ctx.decision.configure(TOOL_EXECUTION_DECISION, {
    version: '2',
    provider: { id: 'timeout', version: '1' },
    mode: 'enforce',
    timeoutMs: 10
  });
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'ask',
    reason: '自动审查超过 0.01 秒未完成，请确认本次操作。'
  });
});

it.each([
  'not json',
  '{"choice":"allow"}',
  '{"choice":"execute","reason":"ok"}',
  '{"choice":"allow","reason":" "}'
])('requires confirmation for malformed model output: %s', async (answer) => {
  const { ctx, agent } = await fixture();
  ctx.llm.registerAdapter(['fixture'], new ReviewAdapter(answer));
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'ask'
  });
});
it('uses settled text blocks after a stream reset, including providers without deltas', async () => {
  const { ctx, agent } = await fixture();
  class SettledReviewer extends LlmAdapter {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'discarded partial' };
      yield { type: 'stream-reset' };
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: '{"choice":"allow","reason":"Confirmed task scope."}' }
      };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['fixture'], new SettledReviewer());
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'allow'
  });
});
it('requires confirmation when no model is available', async () => {
  const { agent } = await fixture();
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'ask'
  });
});

it('finishes an ordinary response without a tool review', async () => {
  const { ctx, agent } = await fixture();
  ctx.llm.registerAdapter(['fixture'], new ReviewAdapter('Finished.'));
  agent.followup(
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] })
  );
  await agent.whenIdle();
  expect(ctx.decision.records(agent.session)).toEqual([]);
  expect(agent.session.workingEvents().at(-1)).toMatchObject({
    type: 'turn/end',
    data: { reason: { kind: 'completed' } }
  });
});

it.each(['tool failures', 'identical retries', 'scheduler fault'] as const)(
  'settles %s at its own boundary',
  async (outcome) => {
    const { ctx, agent } = await fixture();
    ctx.provide('approval', {
      check: async () => ({ kind: 'allow' }),
      request: async () => 'unavailable'
    });
    const execute = vi.fn(async (input: unknown) => {
      const { index } = input as { index: number };
      if (index < 6) throw new Error(`Source ${index} is unavailable`);
      return { index };
    });
    ctx.tools.register({
      name: 'inspectSource',
      description: 'Inspect a source',
      parameters: { type: 'object', properties: { index: { type: 'integer' } } },
      output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'available' }] },
      execute
    });
    const requests: ModelGenerateRequest[] = [];
    ctx.llm.registerAdapter(
      ['fixture'],
      new GovernedLlmAdapter({ fixture: { name: 'Tool receipt fixture' } }, () => ({
        id: 'tool-receipt-fixture',
        async generate(request): Promise<ModelResponse> {
          const index = requests.push(request) - 1;
          return index < 7
            ? {
                content: null,
                toolCalls: [
                  {
                    id: `inspect-${index}`,
                    name: 'inspectSource',
                    arguments: JSON.stringify({
                      index: outcome === 'identical retries' ? 0 : index
                    })
                  }
                ]
              }
            : { content: 'Found a usable source.', toolCalls: [] };
        }
      }))
    );
    if (outcome === 'scheduler fault')
      vi.spyOn(ctx.tools[TOOL_RUNTIME_SCHEDULER], 'prepare').mockRejectedValueOnce(
        new Error('Fixture scheduler preparation failed')
      );
    agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Find a usable source' }]
      })
    );
    await agent.whenIdle();
    const events = agent.session.workingEvents();
    if (outcome === 'scheduler fault') {
      expect(requests).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(events.findLast((event) => event.type === 'turn/end')).toMatchObject({
        data: {
          reason: { kind: 'error', error: { message: 'Fixture scheduler preparation failed' } }
        }
      });
      return;
    }
    if (outcome === 'identical retries') {
      expect(requests).toHaveLength(3);
      expect(execute).toHaveBeenCalledTimes(3);
      expect(events.findLast((event) => event.type === 'turn/end')).toMatchObject({
        data: { reason: { kind: 'blocked', reason: 'tool_recovery_exhausted' } }
      });
      return;
    }
    expect(requests).toHaveLength(8);
    expect(execute).toHaveBeenCalledTimes(7);
    expect(requests.at(-1)?.transcript.filter((message) => message.role === 'tool')).toEqual([
      ...Array.from({ length: 6 }, (_, index) => ({
        role: 'tool',
        toolCallId: `inspect-${index}`,
        isError: true,
        content: `Error: Source ${index} is unavailable`
      })),
      { role: 'tool', toolCallId: 'inspect-6', content: 'available' }
    ]);
    expect(events.findLast((event) => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } }
    });
  }
);

it.each([
  ['workspace.files.remove', 'external-unknown', 'allow'],
  ['shell.run', 'external-unknown', 'ask']
] as const)(
  'uses the actual review for %s instead of its operation label',
  async (capabilityId, sideEffect, choice) => {
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: { prompt: 'The task', approvalMode: 'on_risk' }
    } as RunRecord;
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => run },
      { waiver: async () => null },
      undefined,
      undefined,
      permissionControl
    );
    const review = vi.fn(async () => ({ choice, reason: 'Reviewed exact invocation.' }));
    expect(
      await policy({
        runId: run.id,
        tenantId: run.tenantId,
        capabilityId,
        sideEffect,
        arguments: { path: 'build/cache' },
        review,
        signal: new AbortController().signal
      })
    ).toMatchObject({ kind: choice });
    expect(review).toHaveBeenCalledOnce();
  }
);

it('does not permit a review to waive mandatory confirmation or survive a mode change', async () => {
  const run = {
    id: 'run',
    tenantId: 'tenant',
    status: 'running',
    barrier: { active: false },
    input: { approvalMode: 'on_risk' }
  } as RunRecord;
  const input = {
    runId: run.id,
    tenantId: run.tenantId,
    capabilityId: 'example',
    sideEffect: 'idempotent' as const,
    arguments: {},
    signal: new AbortController().signal
  };
  const review = vi.fn(async () => ({ choice: 'allow' as const, reason: 'ok' }));
  const mandatory = createRunToolApprovalPolicyCore(
    { getRun: async () => run },
    { waiver: async () => 'confirmation-required' },
    undefined,
    undefined,
    permissionControl
  );
  expect(await mandatory({ ...input, review })).toMatchObject({ kind: 'ask' });
  expect(review).not.toHaveBeenCalled();
  const policy = createRunToolApprovalPolicyCore(
    { getRun: async () => run },
    { waiver: async () => null },
    undefined,
    undefined,
    permissionControl
  );
  expect(
    await policy({
      ...input,
      review: async () => {
        run.approvalPolicy = {
          mode: 'always_ask',
          revision: 1,
          updatedAt: new Date().toISOString(),
          updatedBy: 'owner'
        };
        return { choice: 'allow', reason: 'ok' };
      }
    })
  ).toMatchObject({ kind: 'ask', reason: '你选择了「始终询问」，此工具操作需要你的同意。' });
});
