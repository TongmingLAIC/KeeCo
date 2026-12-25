import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import type { ModelGenerateRequest, WithheldHistory } from '@keeco/agent-runtime';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  nativeCurrentRunContext,
  nativeSessionHistoryContext,
  recordedHistoryInputGuard,
  sessionHistoryWithheldEvents
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { recordedResultKind } from './helpers/recorded-results.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** One conversation: a readable document, then a second one whose source can be refused. */
async function world(timeoutMs = 10_000) {
  const f = await evidenceFixture();
  const receipt = async (callId: string, text: string, seq: number) => {
    const trace = { ...f.trace, callId, result: { ...f.trace.result, metadata: { text } } };
    const reference = `call:previous:${callId}`;
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      itemId: reference,
      payload: { ...f.fold.payload, callId }
    });
    return {
      role: 'notice' as const,
      inputId: null,
      seq,
      trace,
      text: JSON.stringify({ traceReference: reference, trace, truncated: false })
    };
  };
  const receipts = [
    await receipt('open', 'Readable document', 3),
    await receipt('closed', 'Revoked document', 4)
  ];
  f.messages.createContextReader.mockImplementation((() => ({
    getCall: async (_run: string, callId: string) =>
      structuredClone(receipts.find((entry) => entry.trace.callId === callId)?.trace ?? null),
    getMessage: async () => null
  })) as never);
  const [open, closed] = receipts.map(({ trace: _trace, ...section }) => section);
  f.run.status = 'running';
  Object.assign(f.run, { idempotencyKey: 'session-input:answered' });
  f.run.input.sessionContext!.sections = [
    { role: 'input', text: 'Compare both documents', inputId: 'first', seq: 1 },
    { role: 'agent', text: 'I will read them', inputId: null, seq: 2 },
    open!,
    closed!,
    { role: 'agent', text: 'Reply quoting the Revoked document', inputId: null, seq: 5 },
    { role: 'input', text: 'Shorten it', inputId: 'second', seq: 6 },
    { role: 'notice', text: 'Host fact of this turn', inputId: null, seq: 0 }
  ];
  const snapshot = f.run.input.sessionContext!;
  const boundary = vi.fn<() => Promise<{ withheld?: WithheldHistory } | null>>(async () => null);
  const runs = {
    getRun: vi.fn(async () => structuredClone(f.run)),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as boolean, reason: 'revoked' }) as never),
    readNativeHistoryBoundary: boundary
  };
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy: 'full', contributorTimeoutMs: timeoutMs })
  );
  cleanup.push(() => composer.release());
  composer.addInputGuard(
    recordedHistoryInputGuard(recordedResultKind('office'), runs, () => f.reader)
  );
  const refuse = (callId: string) =>
    f.authorizeSource.mockImplementation(async (_run, entry) => entry.callId !== callId);
  const onWithheld = vi.fn(sessionHistoryWithheldEvents(f.store));
  const context = () =>
    nativeSessionHistoryContext(runs, composer, timeoutMs, undefined, undefined, onWithheld);
  return {
    ...f,
    runs,
    composer,
    snapshot,
    boundary,
    refuse,
    onWithheld,
    context,
    assemble: (source = context()) => source.assemble({ runId: f.run.id, snapshot, tools: [] })
  };
}

const withheld = { fromSeq: 4, throughSeq: 5 };

it('leaves out a refused source and what was generated from it, and keeps the user’s words', async () => {
  const w = await world();
  w.refuse('closed');
  const history = await w.assemble();
  expect(history.text).not.toContain('Revoked document');
  for (const kept of [
    'Compare both documents',
    'I will read them',
    'Readable document',
    'Shorten it',
    'Host fact of this turn',
    '来源已无法核验'
  ])
    expect(history.text).toContain(kept);
  expect(history.evidence).toMatchObject({ kind: 'keeco.history', value: { withheld } });
  await history.validate();
  const { events } = await w.store.listEvents(w.scope, 'session', { afterSeq: -1 });
  expect(events.filter((event) => event.type === 'input.source_changed')).toEqual([
    expect.objectContaining({
      itemId: 'input:answered',
      payload: expect.objectContaining({ historyWithheld: true })
    })
  ]);
});

it('asks a source again before leaving anything out', async () => {
  const w = await world();
  w.authorizeSource.mockRejectedValueOnce(new Error('source is restarting'));
  const history = await w.assemble();
  expect(history.text).toContain('Revoked document');
  expect(history.evidence).toBeUndefined();
  expect(w.onWithheld).not.toHaveBeenCalled();
});

it('gives a slow check a longer window before refusing it', async () => {
  const w = await world(60);
  w.authorizeSource.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 45));
    return true;
  });
  w.composer.addInputGuard({
    id: 'slow',
    version: '1',
    validate: () => new Promise((resolve) => setTimeout(resolve, 45))
  });
  expect((await w.assemble()).text).toContain('Revoked document');
});

it('stops a Run whose own requests already used the refused source', async () => {
  const w = await world();
  w.boundary.mockResolvedValue({});
  w.refuse('closed');
  await expect(w.assemble()).rejects.toThrow('资料已无法核验，任务已停止');
  w.boundary.mockResolvedValue(null);
  w.authorizeSource.mockResolvedValue(true);
  const source = w.context();
  await w.assemble(source);
  w.refuse('closed');
  await expect(w.assemble(source)).rejects.toThrow('资料已无法核验，任务已停止');
});

it('refuses the whole history when the Run itself lost access', async () => {
  const w = await world();
  w.runs.revalidateSessionRun.mockResolvedValue({ ok: false, reason: 'revoked' } as never);
  await expect(w.assemble()).rejects.toThrow('native_history_context_unauthorized');
  expect(w.runs.getRun).toHaveBeenCalledTimes(1);
});

it('sends only verified history to the model and keeps the same boundary after a restart', async () => {
  const w = await world();
  w.refuse('closed');
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  ledger.seedRun(w.run.id);
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'withheld-test' });
  const generation = await host.mount({
    role: 'api',
    ownerId: 'withheld-test',
    publicationId: 'withheld-publication',
    entries: [{ id: 'persistence', name: 'withheld-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        ['withheld-persistence', createMemoryPersistencePlugin('withheld-persistence', [], table)]
      ])
    )
  });
  const requests: ModelGenerateRequest[] = [];
  host.registerGovernedRoutes({
    routes: { governed: { name: 'withheld fixture' } },
    clientFor: () => ({
      id: 'withheld-fixture',
      generate: async (request) => {
        await request.beforeDispatch?.(request, request.signal);
        requests.push(request);
        return { content: 'done', toolCalls: [] };
      }
    }),
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership
        ? {
            ...invocationFor(ownership, input.callId),
            bindingDigest: w.run.binding!.closureDigest,
            modelIdentifier: null,
            principal: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              subjectId: 'owner',
              subjectKind: 'user',
              source: 'http-session'
            }
          }
        : null;
    },
    historyProjection: nativeCurrentRunContext(w.runs, () => w.composer)
  });
  const start = async (resume: boolean) => {
    const orchestrator = new AgentRunOrchestrator({ bootstrap: host, ledger });
    const selected = await orchestrator.selectOrCreate({
      executionBinding: w.run.binding!,
      sessionContext: w.snapshot,
      historyContext: w.context(),
      ownership: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        conversationId: 'conversation',
        runId: w.run.id,
        runtimeSessionId: 'withheld-session',
        publicationId: 'withheld-publication',
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'fixture' },
      resume
    });
    if (selected.path !== 'bridge') throw new Error('expected bridge');
    return { orchestrator, run: selected.run };
  };
  cleanup.push(() => host.close());
  const first = await start(false);
  await first.orchestrator.deliver(w.run.id, 'one', 'Continue');
  await first.run.whenIdle();
  await first.orchestrator.dispose();
  expect(requests).toHaveLength(1);
  const recorded = (await ledger.loadCorrelations(w.run.id)).find((call) => call.kind === 'model')!
    .modelInput!.request['contextEvidence'] as { value: { withheld?: WithheldHistory } }[];
  expect(recorded[0]!.value.withheld).toEqual(withheld);

  // The source is readable again, but this Run has already answered without it.
  w.authorizeSource.mockResolvedValue(true);
  w.boundary.mockResolvedValue({ withheld: recorded[0]!.value.withheld! });
  const second = await start(true);
  await second.orchestrator.deliver(w.run.id, 'two', 'Go on');
  await second.run.whenIdle();
  await second.orchestrator.dispose();
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(JSON.stringify(request.transcript)).toContain('Readable document');
    expect(JSON.stringify(request.transcript)).not.toContain('Revoked document');
  }
  expect(w.onWithheld).toHaveBeenCalledTimes(1);
});
