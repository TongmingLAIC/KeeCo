import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunFacts } from '@keeco/execution-plane';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ProviderHttpError,
  type SessionModelDelta
} from '@keeco/agent-runtime';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  SessionItemProjection,
  SessionPreviewHub
} from '@keeco/session';
import {
  projectLegacySessionModelMessage,
  SessionAdvance,
  readLegacySessionModelMessage,
  sessionModelDeltaToPreviewFrame
} from '@keeco/execution-plane';

it.each(['approved', 'rejected'] as const)(
  'projects a pre-dispatch approval, then %s on the same item',
  async (decision) => {
    const core = createMemorySessionCore(),
      store = new InMemorySessionStore(core);
    const admission = new InMemorySessionAdmission(core);
    const scope = { tenantId: newEntityId() },
      sessionId = newEntityId(),
      runId = newEntityId();
    await store.createSession({
      ...scope,
      sessionId,
      workspaceId: newEntityId(),
      ownerType: 'human',
      ownerId: newEntityId(),
      title: '',
      now: new Date()
    });
    await store.setMainRun(scope, sessionId, runId);
    const facts: RunFacts = {
      runId,
      status: 'running',
      executionKind: 'harness',
      runRole: 'root',
      output: null,
      failure: null,
      approvalMode: 'always_ask',
      nativeCalls: [],
      nativeApprovals: [
        {
          callId: 'runtime-call',
          toolName: 'files.write',
          argumentsJson: '{"path":"notes.md"}',
          argumentsDigest: 'a'.repeat(64),
          status: 'pending',
          requestedAt: '2026-10-13T01:00:00.000Z',
          decidedAt: null,
          decidedBy: null
        }
      ]
    };
    const service = new SessionService({
      store,
      admission,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async () => ({ outcome: 'refused', reason: 'unused' }),
        cancelRun: async () => true
      }
    });
    const refresh = async () => {
      const advance = new SessionAdvance({
        store,
        admission,
        service,
        runs: { getRun: async () => facts }
      });
      await advance.refreshActivity(scope, sessionId);
      await new SessionItemProjection({ store }).advance(scope, sessionId);
      return (await store.listItems(scope, sessionId)).filter((item) =>
        item.itemId.startsWith('native-call:')
      );
    };
    const pending = await refresh();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toMatchObject({
      callId: 'tool:runtime-call',
      status: 'intended',
      approval: { callId: 'runtime-call', status: 'pending', mode: 'always_ask' }
    });
    expect(
      JSON.parse(String((pending[0]?.payload as Record<string, unknown>)['detail'])).parameters
    ).toBe('{"path":"notes.md"}');
    Object.assign(facts, {
      nativeApprovals: [
        {
          ...facts.nativeApprovals![0],
          status: decision,
          decidedAt: '2026-10-13T01:00:01.000Z',
          decidedBy: 'owner'
        }
      ]
    });
    if (decision === 'approved')
      Object.assign(facts, {
        nativeCalls: [
          {
            runId,
            callId: 'tool:runtime-call',
            attemptId: 'attempt',
            providerOrTool: 'files.write',
            kind: 'tool',
            dispatchState: 'completed',
            intentRecordedAt: '2026-10-13T01:00:02.000Z',
            receiptRecordedAt: '2026-10-13T01:00:03.000Z',
            intent: { arguments: { path: 'notes.md' }, sideEffect: 'idempotent' },
            receipt: { outcome: 'succeeded', result: {} }
          }
        ]
      });
    const finished = await refresh();
    expect(finished).toHaveLength(1);
    expect(finished[0]?.itemId).toBe(pending[0]?.itemId);
    expect(finished[0]?.payload).toMatchObject({
      callId: 'tool:runtime-call',
      status: decision === 'approved' ? 'succeeded' : 'canceled',
      approval: { callId: 'runtime-call', status: decision }
    });
  }
);

it('records the activity a tool declared for itself on its native call and its approval', async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId() },
    sessionId = newEntityId(),
    runId = newEntityId();
  await store.createSession({
    ...scope,
    sessionId,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: newEntityId(),
    title: '',
    now: new Date()
  });
  await store.setMainRun(scope, sessionId, runId);
  const settled = (callId: string, tool: string, path: string) => ({
    runId,
    callId,
    attemptId: 'attempt',
    providerOrTool: tool,
    kind: 'tool' as const,
    dispatchState: 'completed' as const,
    intentRecordedAt: '2026-10-13T01:00:02.000Z',
    receiptRecordedAt: '2026-10-13T01:00:03.000Z',
    intent: { arguments: { path }, schemaDigest: 'schema', sideEffect: 'idempotent' as const },
    receipt: { outcome: 'succeeded' as const, result: {} }
  });
  const facts: RunFacts = {
    runId,
    status: 'running',
    executionKind: 'harness',
    runRole: 'root',
    output: null,
    failure: null,
    tools: [
      {
        capability: 'files.write',
        capabilityVersion: '1',
        plugin: null,
        operations: [],
        activity: 'fileWrite'
      },
      { capability: 'files.read', capabilityVersion: '1', plugin: null, operations: [] },
      {
        capability: 'plugin.sample',
        capabilityVersion: '1',
        plugin: null,
        operations: ['scan', 'refresh'],
        operationActivities: { scan: 'fileFind', refresh: 'fileWrite' }
      }
    ],
    nativeCalls: [
      settled('tool:runtime-call', 'files.write', 'notes.md'),
      settled('tool:runtime-read', 'files.read', 'a.md'),
      {
        ...settled('tool:scan', 'model-facing-alias', 'src'),
        intent: {
          ...settled('tool:scan', 'model-facing-alias', 'src').intent,
          executionPin: { capability: 'plugin.sample', operation: 'scan' }
        }
      },
      {
        ...settled('tool:refresh', 'model-facing-alias', 'src'),
        intent: {
          ...settled('tool:refresh', 'model-facing-alias', 'src').intent,
          executionPin: { capability: 'plugin.sample', operation: 'refresh' },
          activity: 'resourceRead'
        },
        receipt: {
          outcome: 'succeeded',
          toolResultVersion: 'native-tool-result-v1',
          result: {
            isError: false,
            value: {},
            meta: { sessionOutcome: { label: '需核对', tone: 'warning' } }
          }
        }
      },
      {
        ...settled('tool:unverified', 'plugin.sample', 'src'),
        receipt: {
          outcome: 'succeeded',
          toolResultVersion: 'native-tool-result-v1',
          result: { isError: false, value: {}, verification: { outcome: 'unknown' } }
        }
      }
    ],
    nativeApprovals: [
      {
        callId: 'approval-only-call',
        toolName: 'files.write',
        argumentsJson: '{"path":"notes.md"}',
        argumentsDigest: 'a'.repeat(64),
        status: 'pending',
        requestedAt: '2026-10-13T01:00:00.000Z',
        decidedAt: null,
        decidedBy: null
      }
    ]
  };
  const service = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'refused', reason: 'unused' }),
      cancelRun: async () => true
    }
  });
  const advance = new SessionAdvance({
    store,
    admission,
    service,
    runs: { getRun: async () => facts }
  });
  await advance.refreshActivity(scope, sessionId);
  await new SessionItemProjection({ store }).advance(scope, sessionId);
  const payloads = (await store.listItems(scope, sessionId))
    .filter((item) => item.itemId.startsWith('native-call:'))
    .map((item) => item.payload as Record<string, unknown>);
  expect(payloads).toHaveLength(6);
  for (const payload of payloads.filter((payload) => payload['tool'] === 'files.write'))
    expect(payload['toolActivity']).toBe('fileWrite');
  // A tool that declared none leaves nothing behind for the host to guess.
  expect(payloads.find((payload) => payload['tool'] === 'files.read')).not.toHaveProperty(
    'toolActivity'
  );
  expect(payloads.find(({ callId }) => callId === 'tool:scan')).toMatchObject({
    toolActivity: 'fileFind'
  });
  expect(payloads.find(({ callId }) => callId === 'tool:refresh')).toMatchObject({
    toolActivity: 'resourceRead',
    toolOutcome: { label: '需核对', tone: 'warning' }
  });
  expect(payloads.find(({ callId }) => callId === 'tool:unverified')).toMatchObject({
    toolOutcome: { label: '已执行，无法核验', tone: 'warning' }
  });
});

it('projects permission review only for an admitted native tool call', async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: 'tenant' };
  await store.createSession({
    ...scope,
    sessionId: 'session',
    workspaceId: 'workspace',
    ownerType: 'human',
    ownerId: 'owner',
    title: '',
    now: new Date()
  });
  await store.setMainRun(scope, 'session', 'run-native');
  const sessionService = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'refused' as const, reason: 'not needed' }),
      cancelRun: async () => true
    }
  });
  const applicationDeclaration = {
    id: newEntityId(),
    capability: 'shell.run',
    destination: '本机项目与代码'
  };
  const refusedDeclaration = { ...applicationDeclaration, id: newEntityId() };
  const command = {
    runId: 'run-native',
    callId: 'call-native',
    attemptId: 'attempt-native',
    providerOrTool: 'shell.run',
    kind: 'tool' as const,
    intentRecordedAt: '2026-10-12T01:00:00.000Z',
    intent: {
      schemaDigest: 'schema',
      arguments: { script: 'pwd' },
      sideEffect: 'external-unknown' as const,
      applicationDeclaration
    }
  };
  const advance = new SessionAdvance({
    store,
    admission,
    service: sessionService,
    runs: {
      getRun: async () => ({
        runId: 'run-native',
        runRole: 'root',
        status: 'running',
        executionKind: 'harness',
        output: null,
        failure: null,
        nativeCalls: [
          { ...command, dispatchState: 'in-flight' },
          {
            ...command,
            providerOrTool: 'counter.post',
            callId: 'reused',
            attemptId: 'reuse-attempt',
            dispatchState: 'completed',
            receiptRecordedAt: '2026-10-12T01:00:02.500Z',
            receipt: {
              outcome: 'succeeded',
              previouslyApplied: true,
              result: { isError: false, value: { previouslyApplied: true } }
            }
          },
          {
            ...command,
            callId: 'refused',
            attemptId: 'refused-attempt',
            dispatchState: 'completed',
            receiptRecordedAt: '2026-10-12T01:00:03.000Z',
            intent: {
              ...command.intent,
              applicationDeclaration: refusedDeclaration,
              notDispatched: true
            },
            receipt: { outcome: 'failed', reason: 'permission_denied' }
          }
        ],
        nativeApprovals: [
          {
            callId: 'call-native',
            argumentsDigest: 'a'.repeat(64),
            status: 'approved',
            requestedAt: '2026-10-12T01:00:01.000Z',
            decidedAt: '2026-10-12T01:00:02.000Z',
            decidedBy: 'owner'
          }
        ]
      })
    }
  });

  await advance.refreshActivity(scope, 'session');
  await new SessionItemProjection({ store }).advance(scope, 'session');
  const items = await store.listItems(scope, 'session');
  const item = items.find((candidate) => candidate.itemId === 'native-call:run-native:call-native');
  expect(item?.payload).toMatchObject({
    approval: {
      status: 'approved',
      requestDigest: 'a'.repeat(64),
      decidedBy: 'owner'
    }
  });
  const refused = items.find((candidate) => candidate.itemId === 'native-call:run-native:refused');
  expect(item?.payload).toMatchObject({ attemptCount: 1 });
  expect(
    items.find((candidate) => candidate.itemId === 'native-call:run-native:reused')?.payload
  ).toMatchObject({ status: 'succeeded', attemptCount: 0 });
  expect(refused?.payload).toMatchObject({ status: 'failed', attemptCount: 0 });
  const admittedDetail = JSON.parse(String((item?.payload as Record<string, unknown>)['detail']));
  const refusedDetail = JSON.parse(String((refused?.payload as Record<string, unknown>)['detail']));
  expect(admittedDetail).toMatchObject({ applicationDeclaration, permissionReview: 'passed' });
  expect(refusedDetail).toHaveProperty('applicationDeclaration', refusedDeclaration);
  expect(refusedDetail).not.toHaveProperty('permissionReview');
});

it('coalesces a slow publication backlog while sharing the answer and tool name', async () => {
  const ledger = new InMemoryRunStore();
  vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  const frames: SessionModelDelta[] = [];
  let release!: () => void;
  let entered!: () => void;
  const firstPublication = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reasoning = '思'.repeat(64 * 200);
  const text = '正文🙂'.repeat(3000);
  const argumentsText = JSON.stringify({ text: '参数🙂'.repeat(1500) });
  const service = new AgentRunService({
    store: ledger,
    authority: 'test',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    onSessionModelDelta: async (frame) => {
      frames.push(frame);
      if (frames.length === 1) {
        entered();
        await gate;
      }
    },
    targets: [
      new LocalTrustedTarget(
        {
          id: 'fast-model-slow-publisher',
          async generate(request) {
            request.onDelta?.({ reasoning: '开始'.repeat(32) });
            await firstPublication;
            request.onDelta?.({ text: text.slice(0, 64) });
            for (let i = 0; i < reasoning.length; i += 64)
              request.onDelta?.({ reasoning: reasoning.slice(i, i + 64) });
            for (let i = 64; i < text.length; i += 64)
              request.onDelta?.({ text: text.slice(i, i + 64) });
            // Force multiple flushes while the first publication is still blocked.
            for (let i = 0; i < argumentsText.length; i += 4096)
              request.onDelta?.({
                toolCall: { index: 0, name: 'fixture', arguments: argumentsText.slice(i, i + 4096) }
              });
            release();
            return { content: text, reasoning: '开始'.repeat(32) + reasoning, toolCalls: [] };
          }
        },
        []
      )
    ]
  });
  const submitted = await service.submit(
    { idempotencyKey: 'slow-publisher', prompt: 'test', tools: [] },
    {
      principal: null,
      sessionContext: {
        sessionId: 'session',
        sourceInputSeq: 1,
        policyRevision: 1,
        digest: 'test',
        sections: []
      }
    }
  );
  if (submitted.outcome !== 'created') throw new Error('not created');
  try {
    await service.dispatchAll();
    const content = (kind: string) =>
      frames
        .filter((f) => f.contentKind === kind)
        .map((f) => f.delta)
        .join('');
    expect(content('reasoning')).toBe('');
    expect(content('text')).toBe(text);
    expect(content('tool')).toBe('');
    expect(frames.find((frame) => frame.contentKind === 'tool')?.toolCall?.name).toBe('fixture');
    expect(
      frames.filter((f) => f.modelThinking !== undefined).map(sessionModelDeltaToPreviewFrame)
    ).toMatchObject([
      { modelThinking: true, chunkIndex: 0, delta: '' },
      { modelThinking: false, chunkIndex: 1, delta: '' }
    ]);
    expect(JSON.stringify(frames)).not.toContain('开始');
    const order = frames.map((f) => ['reasoning', 'text', 'tool'].indexOf(f.contentKind!));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(frames.every((f) => f.delta.length <= 8192)).toBe(true);
    expect(frames.length).toBeLessThanOrEqual(10);
    const messageFrames = frames.filter((f) => f.contentKind === 'text');
    expect(messageFrames.map((f) => f.chunkIndex)).toEqual(messageFrames.map((_, i) => i));
    const toolFrames = frames.filter((f) => f.contentKind === 'tool');
    expect(toolFrames.map((f) => f.chunkIndex)).toEqual(toolFrames.map((_, i) => i));
    expect(await ledger.getRun(submitted.run.id)).toMatchObject({
      status: 'succeeded',
      output: text
    });
  } finally {
    release();
    await service.quiesce();
  }
});

it('preserves the answer and public summary received before a Session dispatch is canceled', async () => {
  const ledger = new InMemoryRunStore();
  vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  const frames: SessionModelDelta[] = [];
  const service = new AgentRunService({
    store: ledger,
    authority: 'test',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    onSessionModelDelta: async (frame) => {
      frames.push(frame);
    },
    targets: [
      new LocalTrustedTarget(
        {
          id: 'cancel-stream',
          generate: async (request) => {
            request.onDelta?.({ reasoning: '实际推理片段' });
            request.onDelta?.({ reasoningSummary: '先核对条件。' });
            request.onDelta?.({ text: '收到的正文，' });
            request.onDelta?.({ text: '尚未完成' });
            await new Promise<void>((resolve) => {
              if (request.signal?.aborted) resolve();
              else request.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            throw new ProviderHttpError('provider_cancelled', 0, 'canceled');
          }
        },
        []
      )
    ]
  });
  const submitted = await service.submit(
    { idempotencyKey: 'cancel-stream', prompt: 'test', tools: [] },
    {
      principal: null,
      sessionContext: {
        sessionId: 'session',
        sourceInputSeq: 1,
        policyRevision: 1,
        digest: 'test',
        sections: []
      }
    }
  );
  if (submitted.outcome !== 'created') throw new Error('not created');
  const dispatched = service.dispatchAll();
  try {
    await vi.waitFor(() => expect(frames.some((frame) => frame.contentKind === 'text')).toBe(true));
  } finally {
    await service.cancel(submitted.run.id);
  }
  await dispatched;
  const calls = await ledger.listCalls(submitted.run.id);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    status: 'canceled',
    result: {
      content: '收到的正文，尚未完成',
      reasoning: '实际推理片段',
      reasoningSummary: '先核对条件。',
      toolCalls: [],
      partial: true
    }
  });
  expect(readLegacySessionModelMessage(calls[0]!)).toMatchObject({
    text: '收到的正文，尚未完成',
    reasoningSummary: '先核对条件。',
    status: 'cancelled'
  });
  expect((await ledger.getRun(submitted.run.id))?.status).toBe('canceled');
  await service.quiesce();
});

it.each([64, 9000])(
  'streams a public Session summary of %i characters, resets it across retries and projects its final identity',
  async (length) => {
    const reasoning = 'provider reasoning';
    const initialSummary = '先核对第一批资料。';
    const summary = '思'.repeat(length);
    const ledger = new InMemoryRunStore();
    vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const frames: ReturnType<typeof sessionModelDeltaToPreviewFrame>[] = [];
    const hub = new SessionPreviewHub();
    const unsubscribe = hub.subscribe('session', (frame) => frames.push(frame));
    const summaries = () => frames.filter((frame) => frame.contentKind === 'reasoning_summary');
    let retry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      retry = resolve;
    });
    let startAnswer!: () => void;
    const answerGate = new Promise<void>((resolve) => {
      startAnswer = resolve;
    });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const service = new AgentRunService({
      store: ledger,
      authority: 'test',
      scope: { tenantId: 'tenant', workspaceId: 'workspace' },
      onSessionModelDelta: async (frame) => {
        hub.publish(sessionModelDeltaToPreviewFrame(frame));
      },
      targets: [
        new LocalTrustedTarget(
          {
            id: 'streaming-model',
            generate: async (request) => {
              expect(request.stream).toBe(true);
              request.onDelta?.({ reasoningSummary: initialSummary });
              await retryGate;
              request.onDelta?.({ reset: true });
              request.onDelta?.({ reasoning });
              request.onDelta?.({ reasoningSummary: summary });
              await answerGate;
              request.onDelta?.({ text: '第一段' });
              await gate;
              request.onDelta?.({ text: '，第二段' });
              return {
                content: '第一段，第二段',
                reasoning,
                reasoningSummary: summary,
                toolCalls: []
              };
            }
          },
          [
            {
              id: 'plugins.search',
              version: '1.0.0',
              sideEffect: 'none',
              async run() {
                return {};
              }
            }
          ]
        )
      ]
    });
    const submitted = await service.submit(
      { idempotencyKey: 'session-stream', prompt: '搜索资料', tools: ['plugins.search'] },
      {
        principal: null,
        sessionContext: {
          sessionId: 'session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    if (submitted.outcome !== 'created') throw new Error('not created');
    const core = createMemorySessionCore();
    const store = new InMemorySessionStore(core);
    const scope = { tenantId: 'tenant' };
    await store.createSession({
      ...scope,
      sessionId: 'session',
      workspaceId: 'workspace',
      ownerType: 'human',
      ownerId: 'owner',
      title: '',
      now: new Date()
    });
    await store.setMainRun(scope, 'session', submitted.run.id);
    const admission = new InMemorySessionAdmission(core);
    const submitRun = vi.fn(async () => ({ outcome: 'refused' as const, reason: 'not needed' }));
    const sessionService = new SessionService({
      store,
      admission,
      execution: { preflight: async () => ({ ok: true }), submitRun, cancelRun: async () => true }
    });
    const advance = new SessionAdvance({
      store,
      admission,
      service: sessionService,
      runs: {
        getRun: async () => {
          const actual = (await ledger.getRun(submitted.run.id))!;
          return {
            runId: actual.id,
            runRole: 'root',
            status: actual.status,
            executionKind: null,
            calls: await ledger.listCalls(actual.id),
            output: actual.output,
            failure: actual.failure
          };
        }
      }
    });
    const dispatched = service.dispatchAll();
    try {
      await vi.waitFor(() =>
        expect(summaries().map((frame) => frame.delta)).toEqual([initialSummary])
      );
      const first = summaries()[0]!;
      retry();
      await vi.waitFor(() =>
        expect(
          summaries()
            .slice(1)
            .reduce((size, frame) => size + frame.delta.length, 0)
        ).toBe(length)
      );
      const retried = summaries().slice(1);
      expect(retried.map((frame) => frame.delta).join('')).toBe(summary);
      expect(retried.every((frame) => frame.streamEpoch !== first.streamEpoch)).toBe(true);
      expect(retried.every((frame) => frame.itemId === first.itemId)).toBe(true);
      expect(frames).toContainEqual(
        expect.objectContaining({
          streamEpoch: retried[0]!.streamEpoch,
          chunkIndex: 0,
          delta: ''
        })
      );
      expect(
        frames.some((frame) => frame.contentKind === 'reasoning' || frame.delta.includes(reasoning))
      ).toBe(false);
      expect(frames.every((frame) => frame.delta.length <= 8192)).toBe(true);
      expect(frames.filter((frame) => frame.contentKind === 'text' && frame.delta)).toHaveLength(0);
      expect((await ledger.getRun(submitted.run.id))?.status).not.toBe('succeeded');
      startAnswer();
      await vi.waitFor(() => expect(frames.some((frame) => frame.delta === '第一段')).toBe(true));
      expect(frames.find((frame) => frame.delta === '第一段')).toMatchObject({
        sessionId: 'session',
        runId: submitted.run.id,
        contentKind: 'text',
        delta: '第一段'
      });
      await advance.refreshActivity(scope, 'session');
      await new SessionItemProjection({ store }).advance(scope, 'session');
      expect((await store.listItems(scope, 'session'))[0]?.payload).toMatchObject({
        status: 'dispatched'
      });
      expect(submitRun).not.toHaveBeenCalled();
    } finally {
      retry();
      startAnswer();
      finish();
      await dispatched;
      unsubscribe();
    }
    expect(
      frames
        .filter((frame) => frame.contentKind === 'text' && frame.delta)
        .map((frame) => frame.delta)
    ).toEqual(['第一段', '，第二段']);
    expect(frames.slice(1).map((frame) => frame.chunkIndex)).toEqual(
      frames.slice(1).map((_, index) => index)
    );
    const call = (await ledger.listCalls(submitted.run.id))[0]!;
    expect(frames.every((frame) => frame.anchorItemId === `call:${call.id}`)).toBe(true);
    expect(readLegacySessionModelMessage(call)).toMatchObject({
      text: '第一段，第二段',
      reasoningSummary: summary
    });
    expect(readLegacySessionModelMessage(call)).not.toHaveProperty('reasoning');
    const run = { runId: submitted.run.id, runRole: 'root', sourceInputSeq: 1 };
    await projectLegacySessionModelMessage(store, scope, 'session', run, call);
    await projectLegacySessionModelMessage(store, scope, 'session', run, call);
    await new SessionItemProjection({ store }).advance(scope, 'session');
    const items = await store.listItems(scope, 'session');
    expect(items.filter((item) => item.kind === 'agent_message')).toHaveLength(1);
    expect(items.find((item) => item.kind === 'agent_message')?.itemId).toBe(
      `message:${submitted.run.id}:${call.id}`
    );
    expect(items.find((item) => item.kind === 'agent_message')?.payload).toMatchObject({
      reasoningSummaryLength: summary.length
    });
    expect(JSON.stringify(items)).not.toContain('第一段');
    expect(JSON.stringify(items)).not.toContain(summary);
    await advance.advanceSession(scope, 'session');
    const events = (await store.listEvents(scope, 'session', { afterSeq: 0 })).events;
    expect(events.find((event) => event.type === 'run.settled')?.payload).toMatchObject({
      resultItemId: `message:${submitted.run.id}:${call.id}`
    });
    await service.quiesce();
  }
);
