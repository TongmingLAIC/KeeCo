/**
 * F04 (§28): persisted stream results and replay keep the original
 * semantics. WRITTEN, NOT RUN — the unified verification phase (§28.10)
 * executes these.
 *
 * Everything here drives the REAL durable-dispatch waterfall (bridge hook →
 * governed adapter → fixture client) over the fixture MemoryRunLedger:
 * - The acceptance example: delta `你`,`好` plus block-end `你好` saves `你好`
 *   in the receipt — never `你好你好` (block-end replaces, not appends).
 * - Divergent multi-block streams (reasoning + text + tool calls, a text
 *   final that does not extend the streamed prefix) assemble per block with
 *   no cross-concatenation; the receipt is byte-equal to what the stream
 *   settled.
 * - Replay reconstructs the exact recorded blocks, usage, and finish reason
 *   with no provider call.
 * - A FAILED receipt replays its partial output and then the original error
 *   — never a fabricated stop; a CANCELLED receipt stays an abort.
 * - A duplicated finish chunk records and yields exactly one terminal; a
 *   stream that ends without finish gets an explicit failed receipt.
 */
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest';
import { BlockAssembler } from '@keeco/harness/runtime/models';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage, createAssistantMessage } from '@keeco/harness/runtime/types';
import type { GenerateOptions, StreamChunk } from '@keeco/harness/runtime/types';
import type { HarnessGeneration, SessionClaimInput } from '@keeco/harness';
import { AgentRunOrchestrator, HarnessBootstrap, dispatchCallId } from '@keeco/execution-plane';
import type { SessionPreviewFrame } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SessionPreviewHub } from '@keeco/session';
import type {
  ModelClient,
  ModelGenerateRequest,
  ModelResponse,
  ModelStreamDelta
} from '@keeco/agent-runtime';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';
import type { CorrelationRow } from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'f04-model' };

/** What the fixture client does for one generate call. */
type ClientScript =
  | { kind: 'stream'; deltas: ModelStreamDelta[]; response: ModelResponse }
  | { kind: 'fail'; deltas: ModelStreamDelta[]; error: string }
  | { kind: 'await-abort'; deltas: ModelStreamDelta[] };

class ScriptedStreamClient implements ModelClient {
  readonly id = 'f04-stream';
  readonly calls: ModelGenerateRequest[] = [];
  waitBeforeResponse: Promise<void> | undefined;
  script: ClientScript = { kind: 'stream', deltas: [], response: { content: '', toolCalls: [] } };
  constructor(private readonly trace: string[]) {}
  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.calls.push(request);
    this.trace.push('provider');
    for (const delta of this.script.deltas) request.onDelta?.(delta);
    if (this.waitBeforeResponse) await this.waitBeforeResponse;
    if (this.script.kind === 'fail') throw new Error(this.script.error);
    if (this.script.kind === 'await-abort') {
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) return resolve();
        request.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('request aborted (fixture)');
    }
    return this.script.response;
  }
}

describe('F04 — persisted stream results and outcome-true replay', () => {
  // P06: one physical stored log behind the ledger and the persistence
  // backend (this suite never delivers inputs, but the run path it drives
  // is the same one the handoff commits into).
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new ScriptedStreamClient(ledger.events);
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'f04-owner' });
  const previews: SessionPreviewFrame[] = [];
  const previewHub = new SessionPreviewHub();
  const previewSessionId = newEntityId();
  const unsubscribePreviews = previewHub.subscribe(previewSessionId, (frame) =>
    previews.push(frame)
  );
  let projection: ((runId: string, callId: string) => Promise<boolean | void>) | undefined;
  const orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    preview: { publish: (frame) => previewHub.publish({ ...frame, sessionId: previewSessionId }) },
    committedModel: async (runId, callId) => projection?.(runId, callId)
  });
  const backends: MemorySessionPersistence[] = [];
  let generation!: HarnessGeneration;
  /** Toggled by the violation cases; inert (false) for every other test. */
  let duplicateFinish = false;
  let swallowFinish = false;
  let mutateInput = false;
  let emptyMaxTokens = false;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-f04',
    conversationId: 'conv-f04',
    runId: `run-f04${suffix}`,
    runtimeSessionId: `sess-f04${suffix}`,
    publicationId: 'pub-f04',
    generationId: 'gen-f04',
    createdAt: new Date().toISOString()
  });

  const streamOptions = (suffix: string, signal?: AbortSignal): GenerateOptions => ({
    provider: 'governed',
    model: 'f04-model',
    sessionId: SessionId(`sess-f04${suffix}`),
    ...(signal ? { signal } : {}),
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: `probe ${suffix}` }],
        source: { kind: 'user' }
      })
    ] as never
  });

  /** Collect a whole dispatch: chunks that landed plus the terminal error, if any. */
  const collect = async (
    options: GenerateOptions,
    onChunk?: (chunk: StreamChunk) => void
  ): Promise<{ chunks: StreamChunk[]; error?: unknown }> => {
    const service = generation.internalContext().get('llm') as {
      stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    };
    const chunks: StreamChunk[] = [];
    try {
      for await (const chunk of service.stream(options)) {
        chunks.push(chunk);
        onChunk?.(chunk);
      }
      return { chunks };
    } catch (error) {
      return { chunks, error };
    }
  };

  const bridgeRun = async (suffix: string) => {
    ledger.seedRun(`run-f04${suffix}`);
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor(suffix),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    if (selection.path !== 'bridge') throw new Error('F04: expected the bridge path');
    return selection.run;
  };

  const rowOf = (suffix: string, callId: string) =>
    ledger.correlationsOf(`run-f04${suffix}`).find((row) => row.callId === callId) as
      CorrelationRow | undefined;

  const textBlocksOf = (chunks: readonly StreamChunk[]): string =>
    chunks
      .filter(
        (chunk): chunk is Extract<StreamChunk, { type: 'block-end' }> =>
          chunk.type === 'block-end' && chunk.block.type === 'text'
      )
      .map((chunk) => (chunk.block as { text: string }).text)
      .join('');

  it.each([false, true])(
    'exposes the live declaration once and reconciles its final identity (mismatch=%s)',
    async (mismatch) => {
      const suffix = 'declared-tool-' + mismatch;
      await bridgeRun(suffix);
      const call = { id: 'read-one', name: 'lookup', arguments: '{"id":"1"}' };
      client.script = {
        kind: 'stream',
        deltas: [{ toolCall: { index: 1, ...call } }, { toolCallComplete: { index: 1, ...call } }],
        response: {
          content: null,
          toolCalls: [{ ...call, arguments: mismatch ? '{"id":"2"}' : call.arguments }]
        }
      };
      const gate = Promise.withResolvers<void>();
      client.waitBeforeResponse = gate.promise;
      const observed: StreamChunk[] = [];
      const options = streamOptions(suffix);
      const pending = collect(options, (chunk) => observed.push(chunk));
      try {
        await until(() =>
          observed.some((c) => c.type === 'block-end' && c.block.type === 'tool-call')
        );
        expect(rowOf(suffix, dispatchCallId(options))?.receipt).toBeFalsy();
      } finally {
        gate.resolve();
        client.waitBeforeResponse = undefined;
      }
      const result = await pending;
      expect(
        result.chunks.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call')
      ).toEqual([
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', ...call }
        }
      ]);
      if (mismatch) {
        expect(String(result.error)).toContain('provider_changed_completed_tool_call');
      } else {
        expect(result.error).toBeUndefined();
        const replay = await collect(options);
        expect(replay.error).toBeUndefined();
        expect(replay.chunks.some((c) => c.type === 'block-end' && c.providerConfirmed)).toBe(
          false
        );
      }
    }
  );

  it('delivers the early-read marker to an entered durable Session while the model is still pending', async () => {
    const suffix = 'declared-session';
    const run = await bridgeRun(suffix);
    const call = { index: 0, id: 'read-one', name: 'lookup', arguments: '{}' };
    const observed: StreamChunk[] = [];
    run.agent.ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk') observed.push(frame.chunk);
    });
    client.script = {
      kind: 'fail',
      deltas: [{ toolCall: call }, { toolCallComplete: call }],
      error: 'fixture interruption'
    };
    const gate = Promise.withResolvers<void>();
    client.waitBeforeResponse = gate.promise;
    try {
      expect(
        await orchestrator.deliver(
          'run-f04' + suffix,
          'input-stream-probe',
          'Probe the current catalog'
        )
      ).toBe(true);
      await until(() =>
        observed.some((chunk) => chunk.type === 'block-end' && chunk.providerConfirmed)
      );
      expect(ledger.correlationsOf('run-f04' + suffix)).toEqual([
        expect.objectContaining({ kind: 'model', dispatchState: 'in-flight' })
      ]);
    } finally {
      gate.resolve();
      client.waitBeforeResponse = undefined;
      await run.whenIdle();
    }
    expect(ledger.correlationsOf('run-f04' + suffix).map((row) => row.receipt?.outcome)).toEqual([
      'failed'
    ]);
  });

  it('signals private reasoning once per stream and clears it on reset and failure', async () => {
    const suffix = 'thinking';
    await bridgeRun(suffix);
    previews.length = 0;
    client.script = {
      kind: 'fail',
      deltas: [{ reasoning: 'private' }, { reasoning: 'thought' }],
      error: 'provider_truncated'
    };
    const gate = Promise.withResolvers<void>();
    client.waitBeforeResponse = gate.promise;
    const pending = collect(streamOptions(suffix));
    try {
      await until(() => previews.length > 0);
      expect(previews).toMatchObject([{ modelThinking: true, chunkIndex: 0, delta: '' }]);
      expect(previewHub.currentModelStatuses(previewSessionId)).toEqual(previews);
      const request = client.calls.at(-1)!;
      request.onDelta?.({ reset: true });
      await until(() => previews.at(-1)?.modelThinking === false);
      expect(previewHub.currentModelStatuses(previewSessionId)).toEqual([]);
      request.onDelta?.({ reasoning: 'replacement' });
      await until(() => previews.at(-1)?.modelThinking === true);
    } finally {
      gate.resolve();
      client.waitBeforeResponse = undefined;
      await pending;
    }
    expect(previews.map((frame) => frame.modelThinking)).toEqual([true, false, true, false]);
    expect(previews.every((frame) => frame.delta === '')).toBe(true);
    expect(previewHub.currentModelStatuses(previewSessionId)).toEqual([]);
  });

  it('streams a public summary and short text before settlement even with lookup tools', async () => {
    const suffix = 'lookup-reasoning-preview';
    await bridgeRun(suffix);
    previews.length = 0;
    const summary = '查'.repeat(2047) + '📄' + '正在核对可用能力。'.repeat(700);
    client.script = {
      kind: 'stream',
      deltas: [{ reasoningSummary: summary }, { text: '已核对。' }],
      response: {
        content: '已核对。',
        reasoningSummary: summary,
        toolCalls: []
      }
    };
    const gate = Promise.withResolvers<void>();
    client.waitBeforeResponse = gate.promise;
    const options = {
      ...streamOptions(suffix),
      tools: [
        {
          name: 'plugins.search',
          description: 'Find capabilities',
          parameters: { type: 'object' }
        }
      ]
    } satisfies GenerateOptions;
    const pending = collect(options);
    try {
      await until(() => previews.some((frame) => frame.contentKind === 'text'));
      expect(rowOf(suffix, dispatchCallId(options))?.receipt).toBeFalsy();
      const received = previews.filter((frame) => frame.contentKind === 'reasoning_summary');
      expect(received.map((frame) => frame.chunkIndex)).toEqual(received.map((_, index) => index));
      expect(received.every((frame) => frame.delta.isWellFormed())).toBe(true);
      expect(received.map((frame) => frame.delta).join('')).toBe(summary);
      expect(previews.filter((frame) => frame.contentKind === 'text')).toMatchObject([
        { chunkIndex: received.length, delta: '已核对。' }
      ]);
    } finally {
      gate.resolve();
      client.waitBeforeResponse = undefined;
    }
    expect((await pending).error).toBeUndefined();
  });

  it('retracts a model preview when the receipt projector omits the conversation message', async () => {
    const suffix = 'omitted-message';
    await bridgeRun(suffix);
    previews.length = 0;
    const summary = '正在查找所需工具。';
    client.script = {
      kind: 'stream',
      deltas: [{ reasoningSummary: summary }],
      response: {
        content: null,
        reasoningSummary: summary,
        toolCalls: [{ id: 'load', name: 'tools.load', arguments: '{}' }]
      }
    };
    projection = async (runId, callId) => {
      expect(runId).toBe(`run-f04${suffix}`);
      expect(rowOf(suffix, callId)?.receipt?.outcome).toBe('succeeded');
      return false;
    };

    expect((await collect(streamOptions(suffix))).error).toBeUndefined();
    const first = previews.find((frame) => frame.contentKind === 'reasoning_summary');
    expect(first?.delta).toBe(summary);
    expect(previews.filter((frame) => frame.itemId === first?.itemId).at(-1)).toMatchObject({
      streamEpoch: `${first?.streamEpoch}:retracted`,
      chunkIndex: 0,
      contentKind: 'text',
      delta: ''
    });
  });

  it('streams only the final answer summary onto the eventual tool-message identity', async () => {
    const suffix = 'finish-preview';
    await bridgeRun(suffix);
    previews.length = 0;
    const first = '{"status":"blocked","summary":"第一段\\n';
    const second = '第二段","completedStepIndexes":[0]}';
    client.script = {
      kind: 'stream',
      deltas: [
        { toolCall: { index: 0, id: 'final-answer', name: 'agent.finish', arguments: first } },
        { toolCall: { index: 0, arguments: second } }
      ],
      response: {
        content: null,
        toolCalls: [{ id: 'final-answer', name: 'agent.finish', arguments: first + second }]
      }
    };
    let release!: () => void;
    client.waitBeforeResponse = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = collect(streamOptions(suffix));
    try {
      await until(() => previews.some((frame) => frame.contentKind === 'text'));
      expect(client.calls.at(-1)?.streamToolArguments).toBe(true);
      expect(rowOf(suffix, dispatchCallId(streamOptions(suffix)))?.receipt).toBeFalsy();
    } finally {
      release();
      client.waitBeforeResponse = undefined;
    }
    const result = await pending;
    expect(result.error).toBeUndefined();
    const messages = previews.filter((frame) => frame.contentKind === 'text');
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.map((frame) => frame.delta).join('')).toBe('第一段\n第二段');
    expect(messages[0]).toMatchObject({
      itemId: `message:run-f04${suffix}:tool:final-answer`,
      anchorItemId: `native-call:run-f04${suffix}:tool:final-answer`,
      chunkIndex: 0
    });
    expect(messages.at(-1)?.chunkIndex).toBe(messages.length - 1);
  });

  it.each([
    ['after', ['agenda.events.update', 'agent.finish']],
    ['before', ['agent.finish', 'agenda.events.update']]
  ])('leaves no answer on screen when it arrives %s work', async (order, names) => {
    const suffix = `finish-beside-work-${order}`;
    await bridgeRun(suffix);
    previews.length = 0;
    const calls = names.map((name) => ({ id: name, name, arguments: '{"summary":"已改期"}' }));
    client.script = {
      kind: 'stream',
      deltas: calls.map((call, index) => ({ toolCall: { index, ...call } })),
      response: { content: null, toolCalls: calls }
    };
    expect((await collect(streamOptions(suffix))).error).toBeUndefined();
    const shown = previews.filter((frame) => frame.contentKind === 'text');
    if (order === 'after') expect(shown).toEqual([]);
    else expect(shown.at(-1)).toMatchObject({ delta: '', chunkIndex: 0 });
  });

  it('retracts a final answer preview when its model response fails before confirmation', async () => {
    const suffix = 'finish-interrupted';
    await bridgeRun(suffix);
    previews.length = 0;
    client.script = {
      kind: 'fail',
      deltas: [
        {
          toolCall: {
            index: 0,
            id: 'incomplete',
            name: 'agent.finish',
            arguments: '{"summary":"未确认的正文'
          }
        }
      ],
      error: 'fixture interruption'
    };
    const result = await collect(streamOptions(suffix));
    expect(result.error).toBeDefined();
    const messages = previews.filter((frame) => frame.contentKind === 'text');
    expect(messages[0]?.delta).toBe('未确认的正文');
    expect(messages.at(-1)).toMatchObject({ delta: '', chunkIndex: 0 });
    expect(messages.at(-1)?.streamEpoch).not.toBe(messages[0]?.streamEpoch);
    expect(ledger.correlationsOf(`run-f04${suffix}`).some((call) => call.kind === 'tool')).toBe(
      false
    );
  });

  beforeAll(async () => {
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-f04',
      ownerId: 'f04-owner',
      entries: [{ id: 'e-f04-persist', name: 'f04-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'f04-memory-persistence',
            createMemoryPersistencePlugin('f04-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'F04 scripted stream fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
    // Protocol-violation fixtures (F04.2), registered BETWEEN the governed
    // adapter and the bridge's durable-dispatch hook: the hook attaches at
    // the first selectOrCreate and composes outside everything registered
    // here, so these sit next to the adapter where a violating provider
    // would sit. Both stay inert unless a test flips its flag.
    // The hook attaches in the AgentRunBridge constructor — the FIRST
    // selectOrCreate — so force that attachment BEFORE the violation
    // fixtures register: later registrations compose closer to the adapter,
    // which is exactly where a violating provider would sit.
    await bridgeRun('warm');
    await orchestrator.release('run-f04warm');
    const ctx = generation.internalContext();
    ctx.on(
      'llm/stream',
      async function* (
        this: unknown,
        options: GenerateOptions,
        next: () => AsyncIterable<StreamChunk>
      ): AsyncIterable<StreamChunk> {
        if (emptyMaxTokens) {
          yield { type: 'finish', reason: { kind: 'max-tokens' } };
          return;
        }
        if (mutateInput) options.system = 'changed after persistence';
        for await (const chunk of next()) {
          yield chunk;
          if (chunk.type === 'finish' && duplicateFinish) yield chunk;
        }
      }
    );
    ctx.on(
      'llm/stream',
      async function* (
        this: unknown,
        options: GenerateOptions,
        next: () => AsyncIterable<StreamChunk>
      ): AsyncIterable<StreamChunk> {
        for await (const chunk of next()) {
          if (chunk.type === 'finish' && swallowFinish) continue;
          yield chunk;
        }
      }
    );
  });

  afterEach(async () => {
    projection = undefined;
    // Keep the recorded ledger for replay while disposing each case's live
    // loop, as the production settlement owner does.
    for (const runId of orchestrator.bridgedRunIds()) await orchestrator.release(runId);
  });

  afterAll(async () => {
    unsubscribePreviews();
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it('the acceptance example: delta 你/好 plus block-end 你好 stores 你好 once', async () => {
    client.script = {
      kind: 'stream',
      deltas: [{ text: '你' }, { text: '好' }],
      response: {
        content: '你好',
        toolCalls: [],
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 }
      }
    };
    await bridgeRun('a');
    const original = streamOptions('a');
    Object.assign(original, { middlewareCredential: 'fixture-must-not-be-persisted' });
    const first = await collect(original);
    expect(first.error).toBeUndefined();
    const callId = dispatchCallId(streamOptions('a'));
    const row = rowOf('a', callId);
    expect(row?.dispatchState).toBe('completed');
    expect(row?.receipt?.outcome).toBe('succeeded');
    expect(row?.modelInput).toMatchObject({
      version: 'native-model-input-v1',
      request: { messages: [{ role: 'user', content: [{ type: 'text', text: 'probe a' }] }] }
    });
    expect(JSON.stringify(row?.modelInput)).not.toContain('fixture-must-not-be-persisted');
    const result = row?.receipt?.result as { text?: string };
    expect(result.text).toBe('你好');
    expect(row?.receipt?.usage?.totalTokens).toBe(4);
    // The consumer's own stream carries the assembled block once, then stop.
    expect(textBlocksOf(first.chunks)).toBe('你好');
    const finish = first.chunks.find((chunk) => chunk.type === 'finish') as
      { reason?: { kind?: string } } | undefined;
    expect(finish?.reason?.kind).toBe('stop');
  });

  it('refuses a changed envelope under the same legacy call ID without replaying or calling the provider', async () => {
    client.script = {
      kind: 'stream',
      deltas: [],
      response: { content: 'original', toolCalls: [] }
    };
    await bridgeRun('input-conflict');
    const options = streamOptions('input-conflict');
    expect((await collect(options)).error).toBeUndefined();
    const calls = client.calls.length;
    const changed = { ...options, system: 'new instructions' };
    expect(dispatchCallId(changed)).toBe(dispatchCallId(options));
    expect(String((await collect(changed)).error)).toContain('dispatch_identity_conflict');
    expect(client.calls).toHaveLength(calls);
    expect(rowOf('input-conflict', dispatchCallId(options))?.receipt?.result).toMatchObject({
      text: 'original'
    });
  });

  it('withholds finish until the committed public message is projected and retries projection without another model call', async () => {
    const suffix = 'projection-recovery';
    client.script = {
      kind: 'stream',
      deltas: [],
      response: { content: 'Question follows this message', toolCalls: [] }
    };
    await bridgeRun(suffix);
    const options = streamOptions(suffix);
    let projected = 0;
    projection = async (runId, callId) => {
      expect(runId).toBe(`run-f04${suffix}`);
      expect(rowOf(suffix, callId)?.receipt?.outcome).toBe('succeeded');
      projected++;
      if (projected === 1) throw new Error('projection temporarily unavailable');
    };
    const interrupted = await collect(options);
    expect(String(interrupted.error)).toContain('projection temporarily unavailable');
    expect(interrupted.chunks.some((chunk) => chunk.type === 'finish')).toBe(false);
    const modelCalls = client.calls.length;
    const replayed = await collect(options);
    expect(replayed.error).toBeUndefined();
    expect(replayed.chunks.some((chunk) => chunk.type === 'finish')).toBe(true);
    expect(projected).toBe(2);
    expect(client.calls.length).toBe(modelCalls);
  });

  it('refuses source mutation after persistence even across adapter projection', async () => {
    await bridgeRun('input-mutation');
    const calls = client.calls.length;
    mutateInput = true;
    try {
      const options = streamOptions('input-mutation');
      // forAdapter creates a new envelope when dropping foreign replay state.
      options.messages.push(
        createAssistantMessage({
          content: [{ type: 'text', text: 'earlier answer' }],
          source: { provider: 'foreign', model: 'foreign', replayState: {} as never }
        })
      );
      const result = await collect(options);
      expect(JSON.stringify(result.chunks) + String(result.error)).toContain(
        'native_model_input_changed_after_seal'
      );
      expect(client.calls).toHaveLength(calls);
    } finally {
      mutateInput = false;
    }
  });

  it('replaces failed attempt previews without contaminating the saved answer', async () => {
    client.script = {
      kind: 'stream',
      deltas: [
        { text: 'failed fragment' },
        { reasoning: 'failed reasoning' },
        { reset: true },
        { text: 'full answer' }
      ],
      response: { content: 'full answer', toolCalls: [] }
    };
    await bridgeRun('retry');
    const result = await collect(streamOptions('retry'));
    expect(result.error).toBeUndefined();
    const row = rowOf('retry', dispatchCallId(streamOptions('retry')));
    expect(row?.receipt?.result).toMatchObject({ text: 'full answer' });
    expect(JSON.stringify(row?.receipt?.result)).not.toContain('failed');
    expect(textBlocksOf(result.chunks)).toBe('full answer');
  });

  it('retracts a tool-only attempt on provider reset and replays only the replacement call', async () => {
    const suffix = 'tool-only-retry';
    previews.length = 0;
    await bridgeRun(suffix);
    client.script = {
      kind: 'stream',
      deltas: [
        { toolCall: { index: 0, id: 'discard', name: 'unused', arguments: '{"partial":' } },
        { reset: true },
        { toolCall: { index: 0, name: 'lookup', arguments: '{' } },
        { toolCall: { index: 0, id: 'keep', arguments: '}' } }
      ],
      response: { content: null, toolCalls: [{ id: 'keep', name: 'lookup', arguments: '{}' }] }
    };
    const first = await collect(streamOptions(suffix));
    expect(first.error).toBeUndefined();
    expect(first.chunks.some((chunk) => chunk.type === 'stream-reset')).toBe(true);
    const modelStep = new BlockAssembler();
    for (const chunk of first.chunks) modelStep.push(chunk);
    expect(modelStep.blocks().filter((block) => block.type === 'tool-call')).toEqual([
      { type: 'tool-call', id: 'keep', name: 'lookup', arguments: '{}' }
    ]);
    const old = previews.filter((frame) => frame.itemId.endsWith(':tool:discard'));
    expect(old.map((frame) => frame.contentKind)).toEqual(['tool', 'text']);
    expect(old[1]).toMatchObject({ chunkIndex: 0, delta: '' });
    expect(old[1]?.streamEpoch).not.toBe(old[0]?.streamEpoch);
    expect(
      previews.filter((frame) => frame.contentKind === 'tool').map((frame) => frame.toolName)
    ).toEqual(['unused', 'lookup']);
    expect(previews.find((frame) => frame.toolName === 'lookup')?.itemId).toBe(
      `native-call:run-f04${suffix}:tool:keep`
    );
    const saved = rowOf(suffix, dispatchCallId(streamOptions(suffix)))?.receipt;
    expect(saved?.result).toMatchObject({
      toolCalls: [{ id: 'keep', name: 'lookup', arguments: '{}' }]
    });
    expect(JSON.stringify(saved)).not.toContain('discard');
    const replay = await collect(streamOptions(suffix));
    expect(replay.error).toBeUndefined();
    expect(
      replay.chunks.filter(
        (chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'
      )
    ).toHaveLength(1);
    expect(JSON.stringify(replay.chunks)).not.toContain('discard');
  });

  it('a divergent multi-block stream assembles and replays exact blocks, usage and finish without another provider call', async () => {
    client.script = {
      kind: 'stream',
      deltas: [
        { reasoning: 'think' },
        { text: 'par' },
        { toolCall: { index: 0, id: 'call-9', name: 'lookup', arguments: '{"q":' } },
        { toolCall: { index: 0, arguments: ':1}' } }
      ],
      response: {
        content: 'DIFFERENT', // does NOT extend the streamed 'par' prefix
        reasoning: 'think complete',
        toolCalls: [{ id: 'call-9', name: 'lookup', arguments: '{"q":1}' }],
        usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 }
      }
    };
    await bridgeRun('b');
    const first = await collect(streamOptions('b'));
    expect(first.error).toBeUndefined();
    const row = rowOf('b', dispatchCallId(streamOptions('b')));
    expect(row?.receipt?.outcome).toBe('succeeded');
    // Byte-equal to what the stream settled: the streamed text block closed
    // as 'par', the divergent final landed as its OWN block, reasoning got
    // its missing tail completed, and the tool call closed under its id.
    expect(row?.receipt?.result).toEqual({
      text: 'parDIFFERENT',
      reasoning: 'think complete',
      toolCalls: [{ id: 'call-9', name: 'lookup', arguments: '{"q":1}' }],
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
      finish: { kind: 'tool-calls' },
      contextStatistics: expect.objectContaining({
        method: 'utf8-json-bytes',
        precision: 'estimate',
        version: 1
      })
    });
    expect(row?.receipt?.usage?.totalTokens).toBe(18);
    expect(textBlocksOf(first.chunks)).toBe('parDIFFERENT');
    const callsBefore = client.calls.length;
    const replay = await collect(streamOptions('b'));
    expect(replay.error).toBeUndefined();
    expect(client.calls.length).toBe(callsBefore);
    const blocks = replay.chunks.filter(
      (chunk): chunk is Extract<StreamChunk, { type: 'block-end' }> => chunk.type === 'block-end'
    );
    expect(blocks.map((chunk) => chunk.block)).toEqual([
      { type: 'reasoning', text: 'think complete' },
      { type: 'text', text: 'par' },
      { type: 'text', text: 'DIFFERENT' },
      { type: 'tool-call', id: 'call-9', name: 'lookup', arguments: '{"q":1}' }
    ] as never);
    const usage = replay.chunks.find((chunk) => chunk.type === 'usage') as
      { usage?: { totalTokens?: number } } | undefined;
    expect(usage?.usage?.totalTokens).toBe(18);
    const finish = replay.chunks.find((chunk) => chunk.type === 'finish') as
      { reason?: { kind?: string } } | undefined;
    // The recorded finish reason replays VERBATIM — not a default stop.
    expect(finish?.reason?.kind).toBe('tool-calls');
    expect(textBlocksOf(replay.chunks)).toBe('parDIFFERENT');
  });

  it('retains an empty max-tokens result instead of replaying a fabricated stop', async () => {
    await bridgeRun('empty-max');
    emptyMaxTokens = true;
    try {
      const first = await collect(streamOptions('empty-max'));
      expect(first.error).toBeUndefined();
      expect(
        rowOf('empty-max', dispatchCallId(streamOptions('empty-max')))?.receipt?.result
      ).toMatchObject({
        text: '',
        reasoning: '',
        toolCalls: [],
        finish: { kind: 'max-tokens' }
      });
    } finally {
      emptyMaxTokens = false;
    }
    const before = client.calls.length;
    const replay = await collect(streamOptions('empty-max'));
    expect(replay.error).toBeUndefined();
    expect(replay.chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
      reason: { kind: 'max-tokens' }
    });
    expect(client.calls).toHaveLength(before);
  });

  it('a failed receipt replays its partial output and then the original error — never a fabricated stop', async () => {
    client.script = {
      kind: 'fail',
      deltas: [{ text: 'partial output' }],
      error: 'provider exploded (fixture)'
    };
    await bridgeRun('d');
    const first = await collect(streamOptions('d'));
    expect((first.error as Error | undefined)?.message).toMatch(/provider exploded/);
    const row = rowOf('d', dispatchCallId(streamOptions('d')));
    expect(row?.receipt?.outcome).toBe('failed');
    expect(row?.receipt?.reason).toContain('provider exploded');
    expect((row?.receipt?.result as { text?: string } | undefined)?.text).toBe('partial output');
    // Replay: same partial blocks surface, then the original failure again.
    const callsBefore = client.calls.length;
    const replay = await collect(streamOptions('d'));
    expect((replay.error as Error | undefined)?.message).toMatch(/provider exploded/);
    expect(client.calls.length).toBe(callsBefore);
    expect(replay.chunks.some((chunk) => chunk.type === 'finish')).toBe(false);
    expect(textBlocksOf(replay.chunks)).toBe('partial output');
  });

  it('a cancelled receipt stays cancelled on replay — an aborted finish, not success and not a rethrow', async () => {
    client.script = { kind: 'await-abort', deltas: [{ text: 'partial before abort' }] };
    const controller = new AbortController();
    await bridgeRun('e');
    const callsBefore = client.calls.length;
    const dispatch = collect(streamOptions('e', controller.signal));
    await until(() => client.calls.length === callsBefore + 1);
    controller.abort();
    const first = await dispatch;
    expect((first.error as Error | undefined)?.message).toMatch(/aborted/);
    const row = rowOf('e', dispatchCallId(streamOptions('e')));
    expect(row?.receipt?.outcome).toBe('cancelled');
    expect((row?.receipt?.result as { text?: string } | undefined)?.text).toBe(
      'partial before abort'
    );
    // Replay restores the cancellation semantics verbatim.
    const replay = await collect(streamOptions('e'));
    expect(replay.error).toBeUndefined();
    expect(textBlocksOf(replay.chunks)).toBe('partial before abort');
    const finish = replay.chunks.find((chunk) => chunk.type === 'finish') as
      { reason?: { kind?: string; failure?: { code?: string } } } | undefined;
    expect(finish?.reason?.kind).toBe('aborted');
    expect(finish?.reason?.failure?.code).toBe('CANCELLED');
  });

  it('a duplicated finish chunk records exactly one receipt and yields exactly one terminal', async () => {
    duplicateFinish = true;
    try {
      client.script = {
        kind: 'stream',
        deltas: [{ text: 'dup' }],
        response: { content: 'dup', toolCalls: [] }
      };
      await bridgeRun('f');
      const first = await collect(streamOptions('f'));
      expect(first.error).toBeUndefined();
      expect(first.chunks.filter((chunk) => chunk.type === 'finish').length).toBe(1);
      const callId = dispatchCallId(streamOptions('f'));
      expect(ledger.events.filter((event) => event === `receipt:${callId}`).length).toBe(1);
      const row = rowOf('f', callId);
      expect(row?.receipt?.outcome).toBe('succeeded');
      expect((row?.receipt?.result as { text?: string })?.text).toBe('dup');
    } finally {
      duplicateFinish = false;
    }
  });

  it('a stream that ends without a finish chunk gets an explicit failed receipt — never a silently open intent', async () => {
    swallowFinish = true;
    try {
      client.script = {
        kind: 'stream',
        deltas: [{ text: 'unterminated' }],
        response: { content: 'unterminated', toolCalls: [] }
      };
      await bridgeRun('g');
      const outcome = await collect(streamOptions('g'));
      expect((outcome.error as Error | undefined)?.message).toMatch(/ended without a finish chunk/);
      const row = rowOf('g', dispatchCallId(streamOptions('g')));
      expect(row?.receipt?.outcome).toBe('failed');
      expect(row?.receipt?.reason).toContain('ended without a finish chunk');
      expect((row?.receipt?.result as { text?: string } | undefined)?.text).toBe('unterminated');
    } finally {
      swallowFinish = false;
    }
  });
});
