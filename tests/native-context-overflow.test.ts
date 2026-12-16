import { describe, expect, it, vi } from 'vitest';
import {
  currentNativeModelRequest,
  nativeModelBoundary,
  sealModelDispatchInput,
  type CallCorrelationRecord,
  type ModelDispatchInput
} from '@keeco/harness';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import { createAssistantMessage, createUserMessage } from '@keeco/harness/runtime/types';
import {
  confirmedContextOverflow,
  contextOverflowRecovery,
  nextContextRecovery,
  reducedContextRecoveryInput
} from '../packages/execution-plane/src/harness/context-overflow.js';
import {
  createNativeRunCompaction,
  runCompactionSourceDigest
} from '../packages/execution-plane/src/harness/run-compaction.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { historyContentDigest, modelSemanticDigest } from '@keeco/agent-runtime';

async function fixture(contextSnapshots = false) {
  const f = await evidenceFixture();
  f.run.status = 'running';
  const model = {
    identifier: 'model',
    modelCatalogId: 'catalog',
    routeId: 'route',
    providerId: 'fixture-provider',
    routeProtocol: 'openai.chat',
    upstreamModelId: 'model',
    providerBaseUrl: 'https://fixture.invalid/v1'
  };
  f.run.binding = {
    ...f.run.binding!,
    closureDigest: 'binding',
    model: { ...model, semanticDigest: modelSemanticDigest(model) }
  };
  const session = Session.create(SessionId('overflow'));
  session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user', inputId: 'input' },
      content: [{ type: 'text', text: '修复解析器；不要发布。' }]
    }),
    { surfaceOp: 'append' }
  );
  session.append('turn/start', { turn: 1 });
  session.append('request/header', {
    reason: 'initial',
    header: { config: { provider: 'fixture', model: 'model' } }
  });
  session.append('step/start', { turn: 1, step: 1 });
  const context = (text: string) =>
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'plan', text }] },
        content: [{ type: 'text', text }]
      }),
      { surfaceOp: 'append' }
    );
  if (contextSnapshots) {
    context('Earlier plan snapshot');
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'runtime-notice', version: 1, name: 'keeco-lookup:run' },
        content: [{ type: 'text', text: 'Transient lookup hint' }]
      }),
      { surfaceOp: 'append' }
    );
  }
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        source: { provider: 'fixture', model: 'model' },
        content: [{ type: 'text', text: '检查源文件，尚未发布。'.repeat(1000) }]
      })
    },
    { surfaceOp: 'append' }
  );
  session.append('step/end', { turn: 1, step: 1 });
  if (contextSnapshots) context('Current plan snapshot');
  const input: ModelDispatchInput = {
    ...sealModelDispatchInput(
      currentNativeModelRequest({
        boundary: nativeModelBoundary(session.workingEvents()),
        messages: session.deriveMessages()
      })
    ),
    entry: { version: 'native-model-entry-v1', phase: 'entered', attempts: 1, priorAttempts: [] }
  };
  const call: CallCorrelationRecord = {
    runId: f.run.id,
    callId: 'model-call',
    attemptId: 'attempt',
    providerOrTool: 'fixture',
    kind: 'model',
    modelInput: input,
    dispatchState: 'completed',
    receiptRecordedAt: new Date().toISOString(),
    receipt: {
      outcome: 'failed',
      reason: 'context overflow',
      result: {
        text: '',
        reasoning: '',
        toolCalls: [],
        finish: { kind: 'error' },
        contextOverflow: {
          version: 'native-context-overflow-v1',
          requestDigest: input.requestDigest,
          status: 400
        }
      }
    }
  };
  const ledger = { loadCorrelations: vi.fn(async () => [call]) };
  const summaryCall = vi.fn(async () => ({
    modelFingerprint: 'fixture',
    content: '已检查源文件；解析器仍待修复，尚未发布。',
    toolCalls: []
  }));
  const compact = vi.fn(
    createNativeRunCompaction(
      { getRun: async () => f.run, revalidateSessionRun: async () => ({ ok: true as const }) },
      summaryCall,
      async () => ({
        modelId: 'catalog',
        routeId: 'route',
        protocol: 'openai.chat',
        upstreamModelId: 'model',
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 4096
      })
    )
  );
  const options = {
    runId: f.run.id,
    callId: call.callId,
    input,
    reason: 'context overflow',
    session,
    ledger,
    compact,
    held: () => true,
    flush: vi.fn(async () => {})
  };
  const controller = new AbortController();
  return { ...f, input, call, ledger, session, compact, summaryCall, options, controller };
}

describe('native context overflow recovery', () => {
  it('proves superseded host snapshots without admitting unseen user facts or a changed current snapshot', async () => {
    const f = await fixture(true);
    const reduced = await contextOverflowRecovery(f.options)!.reduce(f.controller.signal);
    expect(
      reduced,
      JSON.stringify(
        f.session.workingEvents().filter((event) => event.type === 'compaction/result')
      )
    ).toBe(true);
    expect(JSON.stringify(f.summaryCall.mock.calls)).not.toContain('Transient lookup hint');
    expect(JSON.stringify(f.session.deriveMessages())).not.toContain('Transient lookup hint');
    f.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'runtime-notice', version: 1, name: 'keeco-lookup:run' },
        content: [{ type: 'text', text: 'Restored lookup hint' }]
      }),
      { surfaceOp: 'append' }
    );
    const events = structuredClone(f.session.workingEvents());
    expect(reducedContextRecoveryInput(events, [f.call], f.run.id)).toEqual(f.input);
    const snapshots = events.filter(
      (event) => event.type === 'user/message' && event.data.source.kind === 'runtime-context'
    );
    const latest = snapshots.at(-1)!;
    if (latest.type !== 'user/message') throw new Error('missing context');
    latest.data = { ...latest.data, content: [{ type: 'text', text: 'Changed current snapshot' }] };
    expect(reducedContextRecoveryInput(events, [f.call], f.run.id)).toBeNull();

    const altered = structuredClone(f.session.workingEvents());
    const earlier = altered.find(
      (event) => event.type === 'user/message' && event.data.source.kind === 'runtime-context'
    )!;
    const summary = altered.findLast(
      (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
    )!;
    if (
      earlier.type !== 'user/message' ||
      summary.type !== 'user/message' ||
      summary.data.source.kind !== 'run-summary'
    )
      throw new Error('missing summary');
    earlier.data = { ...earlier.data, source: { kind: 'user', inputId: 'unseen' } };
    summary.data.source.sourceDigest = runCompactionSourceDigest(
      summary.sourceEventSeqs!.map((seq) => {
        const event = altered.find((event) => event.seq === seq)!;
        return event.type === 'user/message'
          ? event.data
          : event.type === 'assistant/message' || event.type === 'tool/result'
            ? event.data.message
            : undefined;
      })
    );
    expect(reducedContextRecoveryInput(altered, [f.call], f.run.id)).toBeNull();
  });
  it('verifies persisted summary sources independently of JSON object key ordering', async () => {
    const f = await fixture();
    expect(await contextOverflowRecovery(f.options)!.reduce(f.controller.signal)).toBe(true);
    const reorder = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reorder)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => b.localeCompare(a))
                .map(([key, child]) => [key, reorder(child)])
            )
          : value;
    const events = reorder(f.session.workingEvents()) as ReturnType<Session['workingEvents']>;
    const calls = reorder([f.call]) as CallCorrelationRecord[];
    expect(reducedContextRecoveryInput(events, calls, f.run.id)).toEqual(f.input);
    const summary = events.findLast(
      (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
    )!;
    summary.sourceEventSeqs!.push(summary.sourceEventSeqs![0]!);
    expect(reducedContextRecoveryInput(events, calls, f.run.id)).toBeNull();
  });
  it('retains legacy digest checks and rejects unknown digest versions', async () => {
    const f = await fixture();
    expect(await contextOverflowRecovery(f.options)!.reduce(f.controller.signal)).toBe(true);
    const events = structuredClone(f.session.workingEvents());
    const summary = events.findLast(
      (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
    );
    if (summary?.type !== 'user/message' || summary.data.source.kind !== 'run-summary')
      throw new Error('missing summary');
    const source = summary.sourceEventSeqs!.map((seq) => {
      const event = events.find((entry) => entry.seq === seq)!;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message' || event.type === 'tool/result')
        return event.data.message;
      throw new Error('invalid source');
    });
    delete summary.data.source.sourceDigestKind;
    summary.data.source.sourceDigest = historyContentDigest(JSON.stringify(source));
    expect(reducedContextRecoveryInput(events, [f.call], f.run.id)).toEqual(f.input);
    Object.assign(summary.data.source, { sourceDigestKind: 'unrecognized-version' });
    expect(reducedContextRecoveryInput(events, [f.call], f.run.id)).toBeNull();
  });
  it('reduces only after confirmed rejection, flushes once and preserves a verifiable restart boundary', async () => {
    const f = await fixture();
    expect(
      await f.compact({ runId: f.run.id, session: f.session, signal: f.controller.signal })
    ).toBe(false);
    const recovery = contextOverflowRecovery(f.options)!;
    expect(await recovery.reduce(f.controller.signal)).toBe(true);
    expect(f.options.flush).toHaveBeenCalledOnce();
    expect(await recovery.reduce(f.controller.signal)).toBe(false);
    expect(f.summaryCall).toHaveBeenCalledOnce();
    const replay = Session.create(
      SessionId('restart'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    expect(replay.deriveMessages()[0]).toEqual((f.input.request.messages as unknown[])[0]);
    expect(reducedContextRecoveryInput(replay.workingEvents(), [f.call], f.run.id)).toEqual(
      f.input
    );
    const next = sealModelDispatchInput({
      boundary: nativeModelBoundary(replay.workingEvents()),
      messages: replay.deriveMessages()
    });
    expect(nextContextRecovery(next, 'retry')).toMatchObject({ attempt: 2 });
    const exhaustedMessages = structuredClone(replay.deriveMessages());
    const anchor = exhaustedMessages.find((message) => message.source.kind === 'run-summary')!;
    if (anchor.source.kind !== 'run-summary' || !anchor.source.recovery)
      throw new Error('missing recovery');
    anchor.source.recovery.attempt = 2;
    const exhausted = sealModelDispatchInput({
      boundary: nativeModelBoundary(replay.workingEvents()),
      messages: exhaustedMessages
    });
    expect(nextContextRecovery(exhausted, 'third-retry')).toBeNull();
    expect(contextOverflowRecovery({ ...f.options, input: exhausted })).toBeNull();
    const newInput = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '继续检查另一个文件。' }]
    });
    expect(
      nextContextRecovery(
        sealModelDispatchInput({
          boundary: { messageId: newInput.id },
          messages: [...exhaustedMessages, newInput]
        }),
        'new-work'
      )
    ).toMatchObject({ attempt: 1 });
    const tampered = structuredClone(replay.workingEvents());
    const summary = tampered.findLast(
      (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
    )!;
    if (summary.type !== 'user/message' || summary.data.source.kind !== 'run-summary')
      throw new Error('missing summary');
    summary.data.source.sourceDigest = 'changed';
    expect(reducedContextRecoveryInput(tampered, [f.call], f.run.id)).toBeNull();
    expect(
      reducedContextRecoveryInput(
        replay.workingEvents(),
        [{ ...f.call, receipt: { outcome: 'cancelled' } }],
        f.run.id
      )
    ).toBeNull();
    const later: CallCorrelationRecord = {
      ...f.call,
      callId: 'later',
      modelInput: { ...next, entry: f.input.entry! }
    };
    expect(
      reducedContextRecoveryInput(replay.workingEvents(), [f.call, later], f.run.id)
    ).toBeNull();
  });

  it.each([
    'text',
    'reasoning',
    'tool',
    'media',
    'unknown',
    'cancelled',
    'unsettled',
    'prepared',
    'digest',
    'untyped'
  ] as const)('refuses %s outcomes as a reason to repeat a request', async (mode) => {
    const f = await fixture();
    const call = structuredClone(f.call);
    const result = call.receipt!.result as Record<string, unknown>;
    if (mode === 'text' || mode === 'reasoning') result[mode] = 'partial output';
    if (mode === 'tool') result.toolCalls = [{ id: 'side-effect', name: 'write', arguments: '{}' }];
    if (mode === 'media') result.media = [{ type: 'image' }];
    const changed = {
      ...call,
      ...(mode === 'unknown' || mode === 'cancelled'
        ? {
            receipt: {
              ...call.receipt!,
              outcome: mode === 'unknown' ? ('external-unknown' as const) : ('cancelled' as const)
            }
          }
        : {}),
      ...(mode === 'unsettled' ? { receiptRecordedAt: '' } : {}),
      ...(mode === 'prepared'
        ? { modelInput: { ...f.input, entry: { ...f.input.entry!, phase: 'prepared' as const } } }
        : {})
    };
    if (mode === 'digest')
      (result.contextOverflow as Record<string, unknown>).requestDigest = 'changed';
    if (mode === 'untyped') delete result.contextOverflow;
    expect(confirmedContextOverflow(changed, f.input.requestDigest)).toBe(false);
    f.ledger.loadCorrelations.mockResolvedValue([changed]);
    await expect(contextOverflowRecovery(f.options)!.reduce(f.controller.signal)).rejects.toThrow(
      'receipt_changed'
    );
    expect(f.summaryCall).not.toHaveBeenCalled();
  });

  it.each(['no-reduction', 'fake-reduction', 'flush', 'holder', 'changed-receipt'] as const)(
    'does not retry after %s',
    async (mode) => {
      const f = await fixture();
      if (mode === 'no-reduction') f.compact.mockResolvedValue(false);
      if (mode === 'fake-reduction') f.compact.mockResolvedValue(true);
      if (mode === 'flush') f.options.flush.mockRejectedValue(new Error('disk unavailable'));
      if (mode === 'holder') f.options.held = () => false;
      if (mode === 'changed-receipt')
        f.ledger.loadCorrelations.mockResolvedValueOnce([f.call]).mockResolvedValue([]);
      const result = contextOverflowRecovery(f.options)!.reduce(f.controller.signal);
      if (mode === 'no-reduction') await expect(result).resolves.toBe(false);
      else await expect(result).rejects.toThrow();
      expect(f.options.flush).toHaveBeenCalledTimes(mode === 'flush' ? 1 : 0);
    }
  );

  it.each(['stop', 'timeout'] as const)(
    'leaves a stalled receipt read on %s without invoking the summarizer',
    async (mode) => {
      vi.useFakeTimers();
      try {
        const f = await fixture();
        f.ledger.loadCorrelations.mockImplementation(() => new Promise(() => {}));
        const result = contextOverflowRecovery(f.options)!.reduce(f.controller.signal);
        const assertion = expect(result).rejects.toThrow(
          mode === 'stop' ? 'stop requested' : 'control_unavailable'
        );
        if (mode === 'stop') f.controller.abort(new Error('stop requested'));
        else await vi.advanceTimersByTimeAsync(5000);
        await assertion;
        expect(f.summaryCall).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
