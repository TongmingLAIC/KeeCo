import { recordedResultKind } from './helpers/recorded-results.js';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { nativeSessionHistoryContext, recordedHistoryInputGuard } from '@keeco/execution-plane';
import { sessionToolEvidence, type RunHistoryScope } from '@keeco/agent-runtime';
import { expect, it, vi } from 'vitest';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function world() {
  const f = await evidenceFixture();
  const trace = {
    ...f.trace,
    tool: 'data.read',
    result: { text: 'Original protected data content' },
    invocation: { ...f.trace.invocation, name: 'data.read', arguments: '{"generationId":"old"}' }
  };
  f.getCall.mockResolvedValue(trace);
  const section = { ...f.section, text: JSON.stringify({ traceReference: f.fold.itemId, trace }) };
  f.run.status = 'running';
  f.run.input.sessionContext!.sections = [section];
  await f.store.foldItemEvent(f.scope, 'session', {
    ...f.fold,
    throughSeq: 1,
    payload: { ...f.fold.payload, tool: 'data.read' }
  });
  const runs = {
    getRun: vi.fn(async () => f.run),
    getRunHistoryScope: vi.fn(async () => structuredClone(f.run)),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
  let reader: typeof f.reader | undefined = f.reader;
  composer.addInputGuard(recordedHistoryInputGuard(recordedResultKind('data'), runs, () => reader));
  const history = nativeSessionHistoryContext(runs, composer);
  const assemble = (signal?: AbortSignal) =>
    history.assemble({
      runId: f.run.id,
      snapshot: structuredClone(f.run.input.sessionContext!),
      tools: [],
      ...(signal ? { signal } : {})
    });
  return {
    ...f,
    runs,
    composer,
    assemble,
    evidence: sessionToolEvidence([section])[0]!,
    readerAvailable: (available: boolean) => {
      reader = available ? f.reader : undefined;
    }
  };
}

it.each(['data', 'office'])(
  '%s validates live identity without loading tools and requires full proof for sealed sources',
  async (kind) => {
    const { run, section } = await evidenceFixture();
    run.status = 'running';
    run.barrier = { active: false, reason: null, targetCheckpointId: null };
    run.input.sessionContext!.sections = [{ ...section, role: 'input' }];
    const getRun = vi.fn(async () => structuredClone(run));
    const getRunHistoryScope = vi.fn(async (): Promise<RunHistoryScope | null> =>
      structuredClone(run)
    );
    const guard = recordedHistoryInputGuard(
      recordedResultKind(kind),
      { getRun, getRunHistoryScope },
      () => undefined
    );
    const request = {
      runId: run.id,
      sessionId: 'session',
      principal: structuredClone(run.input.principal!),
      scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
      transcript: []
    };
    await guard.validate(request);
    getRunHistoryScope.mockResolvedValueOnce(null);
    await expect(guard.validate(request)).rejects.toThrow('history_context_mismatch');
    run.barrier.active = true;
    await expect(guard.validate(request)).rejects.toThrow('history_context_mismatch');
    run.barrier.active = false;
    const altered = structuredClone(run);
    altered.binding = {
      ...altered.binding!,
      principal: { ...request.principal, tenantId: 'other' }
    };
    getRunHistoryScope.mockResolvedValueOnce(altered);
    await expect(guard.validate(request)).rejects.toThrow('history_context_mismatch');
    expect(getRun).not.toHaveBeenCalled();
    run.input.sessionContext!.sections = [section];
    getRun.mockResolvedValueOnce(altered);
    await expect(guard.validate(request)).rejects.toThrow('history_context_mismatch');
    const changed = structuredClone(run);
    changed.input.sessionContext!.sections = [];
    getRun.mockResolvedValueOnce(changed);
    await expect(guard.validate(request)).rejects.toThrow('history_context_mismatch');
    run.input.sessionContext!.sections = [{ ...section, role: 'summary' }];
    await expect(guard.validate(request)).rejects.toThrow('session_authorization_revoked');
    expect(getRun).toHaveBeenCalledTimes(3);
  }
);

it('rejects original Data history before native text assembly when its source is revoked', async () => {
  const w = await world();
  w.authorizeSource.mockResolvedValue(false);
  await expect(w.assemble()).rejects.toThrow('session_evidence_source_denied');
});

it('revalidates the original receipt on dispatch and permits restoration without replacing historical content', async () => {
  const w = await world();
  const projected = await w.assemble();
  expect(projected.text).toContain('Original protected data content');
  const checks = w.authorizeSource.mock.calls.length;
  w.authorizeSource.mockResolvedValue(false);
  await expect(projected.validate()).rejects.toThrow('session_evidence_source_denied');
  expect(w.authorizeSource.mock.calls.length).toBeGreaterThan(checks);
  w.authorizeSource.mockResolvedValue(true);
  await projected.validate();
  expect((await w.assemble()).text).toBe(projected.text);
});

it('refuses an unsupported historical source instead of treating a sealed receipt as authorization', async () => {
  const w = await world();
  w.authorizeSource.mockResolvedValue('unsupported');
  await expect(w.assemble()).rejects.toThrow('data_history_source_unavailable');
});

it('refuses a disappeared original receipt even while the sealed snapshot retains its contents', async () => {
  const w = await world();
  const projected = await w.assemble();
  w.getCall.mockResolvedValue(null);
  await expect(projected.validate()).rejects.toThrow();
});

it.each(['status', 'generation', 'principal', 'snapshot'] as const)(
  'rejects %s changes during source authorization before returning historical content',
  async (changed) => {
    const w = await world();
    w.authorizeSource.mockImplementation(async () => {
      if (changed === 'status') w.run.status = 'canceled';
      if (changed === 'generation') w.run.leaseGeneration = (w.run.leaseGeneration ?? 0) + 1;
      if (changed === 'principal')
        w.run.input.principal = {
          ...w.run.input.principal!,
          subject: { ...w.run.input.principal!.subject, id: 'other' }
        };
      if (changed === 'snapshot') w.run.input.sessionContext!.digest = 'changed';
      return true;
    });
    await expect(w.assemble()).rejects.toThrow(
      /(?:data_history|session_evidence)_context_changed|native_history_context_unauthorized/
    );
  }
);

it('refuses missing or replaced history authority through the original dispatch', async () => {
  const w = await world();
  const projected = await w.assemble();
  w.readerAvailable(false);
  await expect(projected.validate()).rejects.toThrow('data_history_source_unavailable');
  w.readerAvailable(true);
  await projected.validate();
  w.authorizeSource.mockImplementation(async () => {
    w.readerAvailable(false);
    return true;
  });
  await expect(projected.validate()).rejects.toThrow('data_history_source_unavailable');
});

it('does not let an incomplete known Data receipt fall back to ordinary notice text', async () => {
  const w = await world();
  const section = w.run.input.sessionContext!.sections[0]!;
  const wrapper = JSON.parse(section.text);
  delete wrapper.trace.invocation;
  section.text = JSON.stringify(wrapper);
  await expect(w.assemble()).rejects.toThrow('data_history_evidence_unverifiable');
  expect(w.authorizeSource).not.toHaveBeenCalled();
});

it('keeps human text shaped like a Data receipt as human input', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections[0]!.role = 'input';
  w.authorizeSource.mockResolvedValue(false);
  expect((await w.assemble()).text).toContain('Original protected data content');
  expect(w.authorizeSource).not.toHaveBeenCalled();
});

it('preserves cancellation while awaiting original source authority', async () => {
  const w = await world();
  const controller = new AbortController();
  w.authorizeSource.mockImplementation(async () => {
    controller.abort(new Error('history canceled'));
    return true;
  });
  await expect(w.assemble(controller.signal)).rejects.toThrow('history canceled');
});

it('delegates summary-only input to the original summary source reader before disclosure and dispatch', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Derived private summary', inputId: null }
  ];
  // Protocol routing test; original Session item/ledger verification belongs to the real reader suites.
  const check = vi.fn(async () => {});
  Object.assign(w.reader, { readSummarySources: check });
  const projected = await w.assemble();
  expect(check).toHaveBeenCalledTimes(1);
  expect(projected.text).toContain('Derived private summary');
  check.mockRejectedValueOnce(new Error('summary_source_revoked'));
  await expect(projected.validate()).rejects.toThrow('summary_source_revoked');
  await projected.validate();
});

it('refuses summary-only history when its original reader is unavailable', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Unproved old summary', inputId: null }
  ];
  w.readerAvailable(false);
  await expect(w.assemble()).rejects.toThrow('data_history_source_unavailable');
});

it('revalidates current Run authority after awaited summary source authorization', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Derived summary', inputId: null }
  ];
  Object.assign(w.reader, {
    readSummarySources: async () => {
      w.run.status = 'canceled';
    }
  });
  await expect(w.assemble()).rejects.toThrow('native_history_context_unauthorized');
});

it('rechecks an earlier summary after a later Data receipt revokes it', async () => {
  const w = await world();
  w.run.input.sessionContext!.sections = [
    { role: 'summary', text: 'Earlier Data summary', inputId: null },
    ...w.run.input.sessionContext!.sections
  ];
  let allowed = true;
  Object.assign(w.reader, {
    readSummarySources: async () => {
      if (!allowed) throw new Error('summary_source_revoked');
    }
  });
  const assembled = await w.assemble();
  w.authorizeSource.mockImplementation(async () => {
    allowed = false;
    return true;
  });
  await expect(assembled.validate()).rejects.toThrow('summary_source_revoked');
  w.authorizeSource.mockResolvedValue(true);
  allowed = true;
  await assembled.validate();
});
