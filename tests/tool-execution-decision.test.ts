import { afterEach, expect, it, vi } from 'vitest';
import {
  HarnessHost,
  ModuleResolver,
  TOOL_EXECUTION_DECISION,
  reviewToolExecution
} from '@keeco/harness';
import { newEntityId } from '@keeco/ids';
import { SessionId } from '@keeco/harness/runtime/session';
import { LlmAdapter } from '@keeco/harness/runtime/models';
import {
  createUserMessage,
  type GenerateOptions,
  type StreamChunk
} from '@keeco/harness/runtime/types';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import type { RunRecord } from '@keeco/agent-runtime';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of close.splice(0).reverse()) await dispose();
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
    tool: 'project.files.glob',
    arguments: { pattern: '**/*Controller.java' }
  }
};

it('retires the two loop points and defaults the execution point to the current model', async () => {
  const { ctx, agent } = await fixture();
  for (const point of ['agent.turn.complete', 'agent.failure.recover'])
    expect(() =>
      ctx.decision.configure(point, {
        version: '1',
        provider: { id: 'unused', version: '1' },
        mode: 'enforce',
        timeoutMs: 100,
        maxContinuations: 0
      })
    ).toThrow('decision_point_unavailable');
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
    timeoutMs: 500,
    maxContinuations: 0
  });
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'deny'
  });
  expect(evaluate).toHaveBeenCalledOnce();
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

it('finishes an ordinary response without a completion decision', async () => {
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

it.each([
  ['project.files.delete', 'idempotent', 'allow'],
  ['project.shell.run', 'external-unknown', 'ask']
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
      { waiver: async () => null }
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
    { waiver: async () => 'confirmation-required' }
  );
  expect(await mandatory({ ...input, review })).toMatchObject({ kind: 'ask' });
  expect(review).not.toHaveBeenCalled();
  const policy = createRunToolApprovalPolicyCore(
    { getRun: async () => run },
    { waiver: async () => null }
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
  ).toMatchObject({ kind: 'deny' });
});
