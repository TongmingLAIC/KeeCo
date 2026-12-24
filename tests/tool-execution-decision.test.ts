import { afterEach, expect, it, vi } from 'vitest';
import {
  HarnessHost,
  ModuleResolver,
  createDecisionProviderPlugin,
  TOOL_EXECUTION_DECISION,
  reviewDelivery,
  reviewGoalCompletion,
  reviewToolExecution
} from '@keeco/harness';
import { historyContentDigest, nativeToolReceiptLocator } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { GovernedLlmAdapter, HarnessBootstrap } from '@keeco/execution-plane';
import { SessionId, SessionOwnershipLostError } from '@keeco/harness/runtime/session';
import { LlmAdapter } from '@keeco/harness/runtime/models';
import { TOOL_RUNTIME_SCHEDULER } from '@keeco/harness/runtime/tools';
import {
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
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

it.each(['accept', 'superseded', 'revise', 'insufficient', 'allow'])(
  'independently reviews the cited results, bounded on %s',
  async (choice) => {
    const { ctx, agent } = await fixture();
    const adapter = new ReviewAdapter(
      JSON.stringify({
        choice: choice === 'superseded' ? 'accept' : choice,
        reason: 'Verify page 2 of B.'
      })
    );
    ctx.llm.registerAdapter(['fixture'], adapter);
    const runId = newEntityId();
    agent.session.append('turn/start', { turn: 1 });
    agent.session.append('step/start', { turn: 1, step: 1 });
    for (const [id, text] of [
      ['page-a', 'price 10'],
      ['page-b', 'price 12'],
      ['other', 'irrelevant data']
    ] as const) {
      agent.session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: ToolCallId(id),
        name: 'session.attachment.read',
        arguments: '{}'
      });
      agent.session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId: ToolCallId(id),
            isError: false,
            content: [{ type: 'text', text }]
          })
        },
        { surfaceOp: 'append' }
      );
    }
    agent.session.append('step/end', { turn: 1, step: 1 });
    const review = async (step: number, missing = false, preview = false) => {
      agent.session.append('step/start', { turn: 1, step });
      const callId = 'finish-' + step;
      agent.session.append(
        'assistant/message',
        {
          turn: 1,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'fixture', model: 'current' },
            content: [
              { type: 'tool-call', id: ToolCallId(callId), name: 'agent.finish', arguments: '{}' }
            ]
          })
        },
        { surfaceOp: 'append' }
      );
      try {
        return await reviewGoalCompletion(
          agent,
          {
            runId,
            callId,
            summary: 'Equal prices',
            report: { objective: 'Compare both prices' },
            evidence: [
              { callId: 'tool:page-a', resultDigest: historyContentDigest('price 10') },
              {
                callId: missing ? 'gone' : 'page-b',
                resultDigest: historyContentDigest(preview ? 'full content' : 'price 12')
              }
            ]
          },
          new AbortController().signal
        );
      } finally {
        if (choice === 'superseded' && step === 4) {
          agent.session.append('tool/call', {
            turn: 1,
            step,
            callId: ToolCallId(callId),
            name: 'agent.finish',
            arguments: '{}'
          });
          agent.session.append(
            'tool/result',
            {
              turn: 1,
              step,
              message: createToolResultMessage({
                callId: ToolCallId(callId),
                isError: true,
                content: [{ type: 'text', text: 'User input changed.' }]
              }),
              error: { name: 'ToolInputChanged', code: 'TOOL_INPUT_CHANGED' }
            },
            { surfaceOp: 'append' }
          );
        }
        agent.session.append('step/end', { turn: 1, step });
      }
    };
    await expect(review(2, true)).rejects.toMatchObject({ code: 'goal_review_incomplete' });
    await expect(review(3, false, true)).rejects.toThrow('goal_review_incomplete');
    expect(adapter.requests).toHaveLength(0);
    if (choice === 'accept') {
      expect((await review(4)).decisionId).toBe(ctx.decision.records(agent.session)[0]?.id);
      await expect(review(5)).rejects.toMatchObject({ code: 'goal_review_limit' });
    } else if (choice === 'superseded') {
      const stale = await review(4);
      agent.session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Include taxes' }]
        }),
        { surfaceOp: 'append' }
      );
      expect((await review(5)).decisionId).not.toBe(stale.decisionId);
      expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('Include taxes');
      await expect(review(6)).rejects.toMatchObject({ code: 'goal_review_limit' });
    } else {
      await expect(review(4)).rejects.toThrow(
        choice === 'revise'
          ? 'goal_review_revision_required'
          : choice === 'allow'
            ? 'goal_review_unavailable'
            : 'goal_review_limit'
      );
      await expect(review(5)).rejects.toThrow('goal_review_limit');
      await expect(review(6)).rejects.toThrow('goal_review_limit');
    }
    expect(adapter.requests).toHaveLength(choice === 'revise' || choice === 'superseded' ? 2 : 1);
    expect(adapter.requests[0]).toMatchObject({
      provider: 'fixture',
      model: 'current',
      tools: [],
      purpose: 'tool-review'
    });
    expect(adapter.requests[0]?.system).toContain('Independently verify');
    const prompt = JSON.stringify(adapter.requests[0]?.messages);
    for (const part of ['price 10', 'price 12', 'Equal prices', 'Compare both prices'])
      expect(prompt).toContain(part);
    expect(prompt).not.toContain('irrelevant data');
  }
);

it.each(['accept', 'revise', 'insufficient', 'unreadable'])(
  'checks delivered documents once and never holds up the Run on %s',
  async (choice) => {
    const { ctx, agent } = await fixture();
    const adapter = new ReviewAdapter(
      choice === 'unreadable' ? 'looks good' : JSON.stringify({ choice, reason: '客户名写错' })
    );
    ctx.llm.registerAdapter(['fixture'], adapter);
    agent.session.append('turn/start', { turn: 1 });
    agent.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '准备经营分析会材料' }]
      }),
      { surfaceOp: 'append' }
    );
    let step = 0;
    const call = (name: string, callId: string, result?: string) => {
      agent.session.append('step/start', { turn: 1, step: ++step });
      agent.session.append(
        'assistant/message',
        {
          turn: 1,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'fixture', model: 'current' },
            content: [
              { type: 'reasoning', text: 'private thoughts' },
              {
                type: 'tool-call',
                id: ToolCallId(callId),
                name,
                arguments: JSON.stringify({ path: callId + '.md' })
              }
            ]
          })
        },
        { surfaceOp: 'append' }
      );
      if (result !== undefined) {
        agent.session.append('tool/call', {
          turn: 1,
          step,
          callId: ToolCallId(callId),
          name,
          arguments: '{}'
        });
        agent.session.append(
          'tool/result',
          {
            turn: 1,
            step,
            message: createToolResultMessage({
              callId: ToolCallId(callId),
              isError: false,
              content: [{ type: 'text', text: result }]
            })
          },
          { surfaceOp: 'append' }
        );
      }
      agent.session.append('step/end', { turn: 1, step });
    };
    call('workspace.files.read', 'ledger', '客户：鹿原新材');
    call('workspace.files.read', 'huge', 'x'.repeat(96_000));
    call('tools.load', 'catalog', 'tool definitions');
    const runId = newEntityId();
    const review = (callId: string) => {
      call('agent.finish', callId);
      return reviewDelivery(
        agent,
        {
          runId,
          callId,
          summary: '材料已完成',
          documents: [{ name: '材料.docx', text: '客户：沂原新材\n' + '正文\n'.repeat(20_000) }],
          isMaterial: (tool) => tool !== 'tools.load'
        },
        new AbortController().signal
      );
    };
    expect(await review('first')).toEqual(
      choice === 'accept'
        ? { outcome: 'accepted' }
        : choice === 'revise'
          ? { outcome: 'revise', reason: '客户名写错' }
          : { outcome: 'unchecked' }
    );
    expect(await review('second')).toEqual({ outcome: 'unchecked' });
    expect(adapter.requests).toHaveLength(1);
    const [request] = adapter.requests;
    expect(request!.system).toContain('hand over');
    const block = request!.messages[0]!.content[0]!;
    if (block.type !== 'text') throw new Error('missing review state');
    expect(block.text.length).toBeLessThan(100_000);
    for (const part of ['准备经营分析会材料', '鹿原新材', 'ledger.md', '沂原新材'])
      expect(block.text).toContain(part);
    for (const part of ['private thoughts', 'tool definitions', 'xxxx'])
      expect(block.text).not.toContain(part);
    expect(JSON.parse(block.text).facts).toMatchObject({
      omittedResults: 1,
      documents: [{ truncated: true }]
    });
  }
);

it('blocks unavailable review archives without swallowing cancellation or ownership loss', async () => {
  const { agent } = await fixture();
  const abort = new AbortController();
  const review = () =>
    reviewGoalCompletion(
      agent,
      {
        runId: newEntityId(),
        callId: newEntityId(),
        summary: 'Done',
        report: {},
        evidence: [{ callId: 'read', resultDigest: historyContentDigest('OK') }]
      },
      abort.signal
    );
  const missing = new Error('session_history_read_budget_exceeded');
  const lost = new SessionOwnershipLostError(agent.session.id);
  const read = vi.spyOn(agent.session, 'readHistory');
  try {
    read.mockRejectedValueOnce(missing);
    await expect(review()).rejects.toMatchObject({ code: 'goal_review_incomplete' });
    read.mockRejectedValueOnce(lost);
    await expect(review()).rejects.toBe(lost);
    read.mockImplementationOnce(async () => {
      abort.abort();
      throw missing;
    });
    await expect(review()).rejects.toBe(abort.signal.reason);
  } finally {
    read.mockRestore();
  }
});

it('reviews each exact invocation with the current model by default', async () => {
  const { ctx, agent } = await fixture();
  const reason = 'Read "C:\\project" to confirm scope: {"choice":"allow"}';
  const adapter = new ReviewAdapter(JSON.stringify({ reason, choice: 'allow' }));
  ctx.llm.registerAdapter(['fixture'], adapter);
  const first = await reviewToolExecution(agent, invocation, new AbortController().signal);
  expect(first).toMatchObject({ choice: 'allow', reason });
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

it.each(['recent events', 'character budget', 'archived input'] as const)(
  'preserves an earlier user restriction despite %s',
  async (pressure) => {
    const { ctx, agent } = await fixture();
    const adapter = new ReviewAdapter('{"choice":"deny","reason":"Explicit restriction."}');
    ctx.llm.registerAdapter(['fixture'], adapter);
    const add = (text: string, user = false) =>
      agent.session.append(
        'user/message',
        createUserMessage({
          source: user ? { kind: 'user', inputId: 'steer' } : { kind: 'tool-registry' },
          content: [{ type: 'text', text }]
        }),
        { surfaceOp: 'append' }
      );
    if (pressure === 'character budget') add('x'.repeat(47_790));
    const correction = add('Only prepare a draft.', true);
    if (pressure === 'recent events') for (let i = 0; i < 17; i++) add('tool context');
    if (pressure === 'archived input') {
      const read = agent.session.workingEvents.bind(agent.session);
      vi.spyOn(agent.session, 'workingEvents').mockImplementation(() =>
        read().filter((event) => event.seq !== correction.seq)
      );
    }
    await reviewToolExecution(
      agent,
      {
        ...invocation,
        userInputs: [{ inputId: 'steer', sessionEventSeq: correction.seq }]
      },
      new AbortController().signal
    );
    const request = adapter.requests[0]!.messages[0]!.content[0]!;
    if (request.type !== 'text') throw new Error('missing review state');
    const state = JSON.parse(request.text);
    expect(state.evidence).toContainEqual({
      type: correction.type,
      seq: correction.seq,
      data: correction.data
    });
    expect(JSON.stringify(state.evidence).length).toBeLessThanOrEqual(48_000);
  }
);

it('gives successive reviews a shared evidence prefix and each result its call', async () => {
  const { ctx, agent } = await fixture();
  const adapter = new ReviewAdapter('{"choice":"allow","reason":"ok"}');
  ctx.llm.registerAdapter(['fixture'], adapter);
  agent.session.append('turn/start', { turn: 1 });
  agent.session.append(
    'user/message',
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '整理资料' }] }),
    { surfaceOp: 'append' }
  );
  for (let step = 1; step <= 24; step++) {
    const callId = ToolCallId(`read-${step}`);
    agent.session.append('step/start', { turn: 1, step });
    agent.session.append(
      'assistant/message',
      {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'fixture', model: 'current' },
          content: [
            { type: 'tool-call', id: callId, name: 'workspace.files.read', arguments: '{}' }
          ]
        })
      },
      { surfaceOp: 'append' }
    );
    await reviewToolExecution(
      agent,
      { ...invocation, callId: `read-${step}` },
      new AbortController().signal
    );
    agent.session.append('tool/call', {
      turn: 1,
      step,
      callId,
      name: 'workspace.files.read',
      arguments: '{}'
    });
    agent.session.append(
      'tool/result',
      {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          isError: false,
          content: [{ type: 'text', text: `${step} `.repeat(1200) }]
        })
      },
      { surfaceOp: 'append' }
    );
    agent.session.append('step/end', { turn: 1, step });
  }
  const texts = adapter.requests.map((request) => {
    const block = request.messages[0]!.content[0]!;
    return block.type === 'text' ? block.text : '';
  });
  const windows = texts.map((text) => JSON.parse(text).evidence as { type: string; seq: number }[]);
  let extended = 0;
  for (const [index, window] of windows.entries()) {
    expect(JSON.stringify(window).length).toBeLessThanOrEqual(48_000);
    expect(window[0]!.type).toBe('user/message');
    expect(window[1]!.type).toBe('assistant/message');
    const earlier = windows[index - 1];
    if (earlier && JSON.stringify(window.slice(0, earlier.length)) === JSON.stringify(earlier))
      extended++;
  }
  expect(extended).toBeGreaterThanOrEqual(20);
});

it('reviews a long conversation with every user message in evidence', async () => {
  const { ctx, agent } = await fixture();
  const adapter = new ReviewAdapter('{"choice":"allow","reason":"ok"}');
  ctx.llm.registerAdapter(['fixture'], adapter);
  for (let index = 0; index < 20; index++)
    agent.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `要求-${index}` }]
      }),
      { surfaceOp: 'append' }
    );
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'allow'
  });
  const block = adapter.requests[0]!.messages[0]!.content[0]!;
  const text = block.type === 'text' ? block.text : '';
  for (let index = 0; index < 20; index++) expect(text).toContain(`要求-${index}`);
});

it('asks without sending incomplete user evidence to the automatic reviewer', async () => {
  const { ctx, agent } = await fixture();
  const adapter = new ReviewAdapter('{"choice":"allow","reason":"ok"}');
  ctx.llm.registerAdapter(['fixture'], adapter);
  agent.session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'x'.repeat(48_001) }]
    }),
    { surfaceOp: 'append' }
  );
  expect(await reviewToolExecution(agent, invocation, new AbortController().signal)).toMatchObject({
    choice: 'ask'
  });
  expect(adapter.requests).toHaveLength(0);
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
  '{"choice":"allow","reason":"ok","approval":true}',
  '{"choice":"deny","choice":"allow","reason":"ok"}',
  '{"choice":"deny","ch\\u006fice":"allow","reason":"ok"}',
  '{"choice":"allow","reason":"no","rea\\u0073on":"ok"}',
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
it.each(['unsettled', 'tool-call'] as const)(
  'never releases a call on a %s review response',
  async (mode) => {
    const { ctx, agent } = await fixture();
    class InvalidReview extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        const text = '{"choice":"allow","reason":"ok"}';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        if (mode === 'tool-call') {
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield {
            type: 'block-end',
            index: 1,
            block: { type: 'tool-call', id: ToolCallId('second'), name: 'ignored', arguments: '{}' }
          };
        }
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['fixture'], new InvalidReview());
    expect(
      await reviewToolExecution(agent, invocation, new AbortController().signal)
    ).toMatchObject({ choice: 'ask' });
  }
);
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
      expect(requests).toHaveLength(6);
      expect(execute).toHaveBeenCalledTimes(6);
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
  ['unchanged results', 20, 'tool_loop_exhausted'],
  ['alternating requests', 20, 'tool_loop_exhausted'],
  ['reformatted arguments', 20, 'tool_loop_exhausted'],
  ['reformatted failures', 6, 'tool_recovery_exhausted'],
  ['alternating with progress', 25, undefined],
  ['varied failures', 12, 'tool_recovery_exhausted'],
  ['changing results', 25, undefined],
  ['slow unchanged results', 25, undefined]
] as const)('bounds a run that makes no progress through %s', async (kind, steps, reason) => {
  const { ctx, agent } = await fixture();
  ctx.provide('approval', {
    check: async () => ({ kind: 'allow' }),
    request: async () => 'unavailable'
  });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let executed = 0;
  ctx.tools.register({
    name: 'poll',
    description: 'Poll a source',
    parameters: { type: 'object', properties: { index: { type: 'integer' } } },
    output: {
      schema: { type: 'integer' },
      render: (_input, value) => [{ type: 'text', text: `${value}` }]
    },
    projectContent(exec, result) {
      if (result.isError) return;
      return [...result.content, { type: 'text', text: nativeToolReceiptLocator(exec.callId) }];
    },
    async execute() {
      executed++;
      if (kind === 'slow unchanged results') now += 6_000;
      if (kind === 'reformatted failures') throw new Error('Unavailable');
      if (kind === 'varied failures') throw new Error(`Failure ${executed}`);
      return kind === 'changing results' || (kind === 'alternating with progress' && executed % 2)
        ? executed
        : 0;
    }
  });
  let requests = 0;
  ctx.llm.registerAdapter(
    ['fixture'],
    new GovernedLlmAdapter({ fixture: { name: 'Loop fixture' } }, () => ({
      id: 'loop-fixture',
      async generate(): Promise<ModelResponse> {
        const index = requests++;
        return index < 25
          ? {
              content: null,
              toolCalls: [
                {
                  id: `poll-${index}`,
                  name: 'poll',
                  arguments: kind.startsWith('reformatted')
                    ? JSON.stringify({ index: 0 }) + ' '.repeat(index)
                    : JSON.stringify({
                        index: kind.startsWith('alternating')
                          ? index % 2
                          : kind === 'varied failures'
                            ? index
                            : 0
                      })
                }
              ]
            }
          : { content: 'Done.', toolCalls: [] };
      }
    }))
  );
  try {
    agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Poll' }] })
    );
    await agent.whenIdle();
  } finally {
    clock.mockRestore();
  }
  expect(executed).toBe(steps);
  expect(
    agent.session.workingEvents().findLast((event) => event.type === 'turn/end')
  ).toMatchObject({
    data: { reason: reason ? { kind: 'blocked', reason } : { kind: 'completed' } }
  });
});

it('keeps reading while one read waits for a person, and asks one question at a time', async () => {
  const { ctx, agent } = await fixture();
  const log: string[] = [];
  const answers = new Map<string, () => void>();
  let granted = false;
  ctx.provide('approval', {
    check: async (execution) =>
      execution.name === 'open' || granted ? { kind: 'allow' } : { kind: 'ask' },
    request: async ({ callId }) => {
      log.push(`ask ${callId}`);
      await new Promise<void>((resolve) => answers.set(callId, resolve));
      granted = true;
      return 'allowed-once';
    }
  });
  for (const name of ['guarded', 'open'])
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      sideEffect: 'none',
      isConcurrencySafe: () => true,
      output: {
        schema: { type: 'string' },
        render: (_input, value) => [{ type: 'text', text: `${value}` }]
      },
      async execute(_input, { callId }) {
        log.push(`run ${callId}`);
        return callId;
      }
    });
  let requests = 0;
  ctx.llm.registerAdapter(
    ['fixture'],
    new GovernedLlmAdapter({ fixture: { name: 'Fixture' } }, () => ({
      id: 'fixture',
      async generate(): Promise<ModelResponse> {
        return requests++
          ? { content: 'Done.', toolCalls: [] }
          : {
              content: null,
              toolCalls: [
                { id: 'first', name: 'guarded', arguments: '{}' },
                { id: 'second', name: 'guarded', arguments: '{}' },
                { id: 'third', name: 'open', arguments: '{}' }
              ]
            };
      }
    }))
  );
  agent.followup(
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read' }] })
  );
  await vi.waitFor(() => expect(log).toEqual(['ask first', 'run third']));
  answers.get('first')!();
  await agent.whenIdle();
  expect(log.slice(2).sort()).toEqual(['run first', 'run second']);
  expect(
    agent.session
      .workingEvents()
      .filter((event) => event.type === 'tool/result')
      .map((event) => event.data.message.source.callId)
  ).toEqual(['first', 'second', 'third']);
});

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
