import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  defineNativeTargetToolDefinitions,
  createAgentRunSessionExecutionPort
} from '@keeco/execution-plane';
import { SessionService, type SessionActorRef, openSqliteSessionStore } from '@keeco/session';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { withAgentBindingUse } from '../packages/execution-plane/dist/agent-binding-use.js';
import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  isBindingIntact,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  AgentRunService,
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  type BoundTool,
  type ExecutionBinding,
  type ExecutionBindingAuthorityDeps,
  type ExecutionPrincipal,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import { localAdmissionRunPort, localSessionAdmission } from './helpers/local-stores.js';

// Binding/authorization protocol only: model catalog facts are metadata fixtures.
// No ModelClient, model responses, provider calls or execution are used.
const principal: ExecutionPrincipal = {
  tenantId: newEntityId(),
  workspaceId: 'personal',
  subject: { kind: 'user', id: newEntityId() },
  source: 'http-session',
  delegatedBy: null
};
const pin = () => ({
  installationId: newEntityId(),
  itemId: newEntityId(),
  revisionId: newEntityId(),
  versionId: newEntityId(),
  artifactDigest: 'sha256:' + 'a'.repeat(64)
});
const tool = (sources?: ReturnType<typeof pin>[]): BoundTool => ({
  capability: 'agenda.events.read',
  capabilityVersion: '1',
  plugin: null,
  operations: [],
  ...(sources === undefined ? {} : { applicationSources: sources })
});
function bound(tools: BoundTool[]) {
  return buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools,
    skills: [],
    budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
}
function fixture() {
  let current = [pin()];
  let allowed = true;
  const sourcePort: NonNullable<ExecutionBindingAuthorityDeps['applicationSources']> = {
    resolve: vi.fn(async () => current),
    revalidate: vi.fn(async (_principal, selected) => {
      if (!allowed) throw new Error('source_revoked');
      expect(selected.applicationSources).toBeDefined();
    }),
    withCommitGuard: vi.fn(async (_principal, _tools, task) => {
      if (!allowed) throw new Error('source_revoked');
      const result = await task();
      if (!allowed) throw new Error('source_revoked');
      return result;
    })
  };
  const target: ExecutionTarget = {
    id: 'isolated-native',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) => id === 'agenda.events.read',
    describeCapability: (id) =>
      id === 'agenda.events.read'
        ? {
            id,
            version: '1',
            sideEffect: 'none',
            run: async () => {
              throw new Error('no tool dispatch');
            }
          }
        : null,
    execute: async () => {
      throw new Error('no execution');
    }
  };
  const model = {
    modelCatalogId: newEntityId(),
    routeId: newEntityId(),
    providerId: newEntityId(),
    routeProtocol: 'openai.chat' as const,
    upstreamModelId: 'metadata-only',
    providerBaseUrl: 'https://fixture.invalid/v1'
  };
  const deps: ExecutionBindingAuthorityDeps = {
    account: { userById: async () => ({ status: 'active' }) },
    services: null,
    agents: null,
    skills: null,
    plugins: null,
    model: { defaultIdentifier: async () => 'metadata-only', resolveAuthorized: async () => model },
    targets: [target],
    scope: { tenantId: principal.tenantId, workspaceId: principal.workspaceId },
    applicationSources: sourcePort
  };
  const authority = new ExecutionBindingAuthority(deps);
  const input = (existing: ExecutionBinding | null = null) => ({
    submission: {
      idempotencyKey: 'source-binding',
      prompt: 'protocol fixture',
      tools: ['agenda.events.read']
    },
    principal,
    scope: deps.scope,
    agent: null,
    existing
  });
  async function resolve(existing: ExecutionBinding | null = null) {
    const result = await authority.resolveForSubmission(input(existing));
    if (!result.ok) throw new Error(result.reason + ': ' + result.message);
    return result.binding;
  }
  return {
    authority,
    deps,
    sourcePort,
    input,
    resolve,
    current: () => current,
    setCurrent(value: typeof current) {
      current = value;
    },
    revoke() {
      allowed = false;
    }
  };
}

it('strictly validates application source references and includes them in the original binding digest', () => {
  const selected = [pin()];
  const value = bound([tool(selected)]);
  const original = structuredClone(selected);
  selected[0]!.revisionId = newEntityId();
  expect(value.tools[0]!.applicationSources).toEqual(original);
  expect(isBindingIntact(value)).toBe(true);
  const changed = structuredClone(value);
  (changed.tools[0]!.applicationSources![0] as { revisionId: string }).revisionId = newEntityId();
  expect(isBindingIntact(changed)).toBe(false);
  for (const invalid of [
    [{ ...pin(), revisionId: 'not-an-entity' }],
    [{ ...pin(), artifactDigest: 'not-a-digest' }],
    [original[0]!, original[0]!],
    Array.from({ length: 129 }, pin),
    [{ ...pin(), secret: 'must-not-enter-binding' }]
  ])
    expect(() => bound([tool(invalid)])).toThrow();
  expect(Object.hasOwn(bound([tool()]).tools[0]!, 'applicationSources')).toBe(false);
});

it('resolves sources at new admission, preserves inherited revisions, and distinguishes an explicitly empty selection', async () => {
  const f = fixture();
  const old = await f.resolve();
  expect(old.tools[0]!.applicationSources).toEqual(f.current());
  f.setCurrent([{ ...f.current()[0]!, revisionId: newEntityId() }]);
  const continued = await f.resolve(old);
  expect(continued.tools[0]!.applicationSources).toEqual(old.tools[0]!.applicationSources);
  expect(f.sourcePort.resolve).toHaveBeenCalledTimes(1);
  expect((await f.resolve()).tools[0]!.applicationSources).toEqual(f.current());
  f.setCurrent([]);
  const empty = await f.resolve();
  expect(empty.tools[0]!.applicationSources).toEqual([]);
  f.setCurrent([pin()]);
  expect((await f.resolve(empty)).tools[0]!.applicationSources).toEqual([]);
  f.revoke();
  await expect(f.resolve(old)).rejects.toThrow();
});

it('requires the original source owner at continuation and commit, and retains its guard around free-run work', async () => {
  const f = fixture();
  const sealed = await f.resolve();
  const { applicationSources: _sources, ...withoutSources } = f.deps;
  const absent = new ExecutionBindingAuthority(withoutSources);
  expect((await absent.resolveForSubmission(f.input(sealed))).ok).toBe(false);
  await expect(absent.withBindingCommitGuard(sealed, async () => {})).rejects.toThrow();
  await expect(
    f.authority.withBindingCommitGuard(
      sealed,
      async () => {
        f.revoke();
        return 'not committed';
      },
      { newAdmission: true }
    )
  ).rejects.toThrow();
  expect(f.sourcePort.withCommitGuard).toHaveBeenCalledTimes(1);
});

async function claim(binding: ExecutionBinding, capabilityId: string) {
  const store = new InMemoryRunStore();
  const now = new Date(),
    runId = newEntityId();
  const created = await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'source-binding-protocol',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: binding.tools.map((tool) => tool.capability),
    budget: binding.budget,
    binding,
    principal,
    history: null,
    now
  });
  await store.advanceDriver(runId, created.run.driverVersion, { status: 'running' }, now);
  await store.createCall({
    callId: newEntityId(),
    runId,
    kind: capabilityId === 'model.generate' ? 'model' : 'tool',
    capabilityId,
    capabilityVersion: '1',
    input: {},
    idempotencyKey: 'claim-source',
    sideEffect: 'none',
    deadlineAt: null,
    now
  });
  const result = await store.claimDispatch({
    workerId: 'source-binding-worker',
    leaseTtlMs: 60000,
    now
  });
  if (!result) throw new Error('original store claim missing');
  return result;
}

it('checks the sealed sources of the dispatched tool without blocking unrelated tools or model metadata', async () => {
  const f = fixture();
  const original = await f.resolve();
  const sealed = buildExecutionBinding({
    ...original,
    tools: [...original.tools, { ...tool(), capability: 'local.other' }]
  });
  f.revoke();
  expect(
    (await f.authority.revalidateForDispatch(await claim(sealed, 'agenda.events.read'))).ok
  ).toBe(false);
  vi.mocked(f.sourcePort.revalidate).mockClear();
  expect((await f.authority.revalidateForDispatch(await claim(sealed, 'local.other'))).ok).toBe(
    true
  );
  expect((await f.authority.revalidateForDispatch(await claim(sealed, 'model.generate'))).ok).toBe(
    true
  );
  expect(f.sourcePort.revalidate).not.toHaveBeenCalled();
});

it('does not let a source guard mutate the sealed facts used by the task', async () => {
  const f = fixture();
  const sealed = await f.resolve();
  const original = structuredClone(sealed);
  f.sourcePort.withCommitGuard = async (_principal, tools, task) => {
    (tools[0]!.applicationSources![0] as { revisionId: string }).revisionId = newEntityId();
    return task();
  };
  await expect(
    f.authority.withBindingCommitGuard(sealed, async () => 'should not run')
  ).rejects.toThrow();
  expect(sealed).toEqual(original);
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function ledgerFixture(withSessions = false) {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), 'keeco-source-binding-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  if (!withSessions)
    await db.query(
      'CREATE TABLE IF NOT EXISTS session_aliases(session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
    );
  await db.query('CREATE TABLE source_control(active INTEGER NOT NULL)');
  await db.query('INSERT INTO source_control VALUES (1)');
  const originalGuard = f.sourcePort.withCommitGuard;
  f.sourcePort.withCommitGuard = (execution, tools, task, options) => {
    if (
      options?.newAdmission &&
      tools.some((tool) => JSON.stringify(tool.applicationSources) !== JSON.stringify(f.current()))
    )
      throw new Error('source_revision_stale');
    return db.withCommitGuard(
      [{ sql: 'SELECT 1 FROM source_control WHERE active=1', expectRows: 1, beforeCommit: true }],
      () => originalGuard(execution, tools, task, options)
    );
  };
  const options = {
    store,
    targets: [],
    resolver: f.authority,
    revalidator: f.authority,
    scope: f.deps.scope,
    authority: 'isolated-source-binding'
  };
  return {
    ...f,
    db,
    store,
    options,
    service: new AgentRunService(options),
    request: () => ({ ...f.input().submission, idempotencyKey: newEntityId() }),
    context: { principal }
  };
}

it('preserves an accepted source-only Run across updates but refuses a stale preflight binding', async () => {
  const f = await ledgerFixture();
  const preflight = await f.resolve();
  const first = await f.service.submit(f.request(), f.context);
  if (first.outcome !== 'created' || !first.run.binding) throw new Error('Original Run missing');
  f.setCurrent([{ ...f.current()[0]!, revisionId: newEntityId() }]);
  await expect(
    f.service.submit(f.request(), { ...f.context, existingBinding: preflight })
  ).rejects.toThrow('source_revision_stale');
  const continued = await f.service.submit(f.request(), {
    ...f.context,
    existingBinding: first.run.binding
  });
  expect(continued.outcome).toBe('created');
  if (continued.outcome !== 'created') throw new Error('Original Run refused');
  expect(continued.run.binding?.tools).toEqual(first.run.binding.tools);
  expect((await f.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(2);
});

it('refuses source-only submissions without a commit guard and rolls back a final SQL revocation', async () => {
  const f = await ledgerFixture();
  const unguarded = new AgentRunService({
    ...f.options,
    resolver: { resolveForSubmission: f.authority.resolveForSubmission.bind(f.authority) }
  });
  expect(await unguarded.submit(f.request(), f.context)).toMatchObject({
    outcome: 'refused',
    reason: 'missing_service'
  });
  expect((await f.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(0);
  await f.db.query(
    'CREATE TRIGGER revoke_source AFTER INSERT ON agent_runs BEGIN UPDATE source_control SET active=0; END'
  );
  await expect(f.service.submit(f.request(), f.context)).rejects.toThrow();
  expect((await f.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(0);
  expect((await f.db.query('SELECT active FROM source_control')).rows[0]?.active).toBe(1);
});

it('requires a source use guard and preserves unknown external outcomes after revocation', async () => {
  const f = fixture();
  const sealed = await f.resolve();
  const action = vi.fn(async () => 'must not run');
  await expect(withAgentBindingUse(sealed, undefined, action)).rejects.toThrow();
  expect(action).not.toHaveBeenCalled();
  await expect(
    withAgentBindingUse(
      sealed,
      f.authority.withBindingCommitGuard.bind(f.authority),
      async (effectCompleted) => {
        effectCompleted();
        f.revoke();
        return 'effect completed';
      },
      'external-unknown'
    )
  ).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
});

it('limits use guards to the dispatched capability while retaining explicit empty selections', async () => {
  const f = fixture();
  f.setCurrent([]);
  const sealed = await f.resolve();
  f.revoke();
  const guard = f.authority.withBindingCommitGuard.bind(f.authority);
  for (const capabilityId of ['model.generate', 'local.other'])
    await expect(
      withAgentBindingUse(sealed, guard, async () => 'ok', 'none', capabilityId)
    ).resolves.toBe('ok');
  await expect(
    withAgentBindingUse(sealed, guard, async () => 'denied', 'none', 'agenda.events.read')
  ).rejects.toThrow('source_revoked');
  expect(f.sourcePort.withCommitGuard).toHaveBeenCalledTimes(1);
});

it.each(['replace-tools', 'guard-tail', 'task-binding', 'options'] as const)(
  'rejects source commit facts changed at %s',
  async (mode) => {
    const f = fixture();
    const sealed = await f.resolve();
    const before = structuredClone(sealed);
    const action = vi.fn(async () => {
      if (mode === 'task-binding')
        (sealed.tools[0]!.applicationSources![0] as { revisionId: string }).revisionId =
          newEntityId();
      return 'result';
    });
    f.sourcePort.withCommitGuard = async (_principal, tools, task, options) => {
      if (mode === 'replace-tools') (tools as BoundTool[]).splice(0, 1);
      if (mode === 'options') options!.newAdmission = false;
      const result = await task();
      if (mode === 'guard-tail')
        (tools[0]!.applicationSources![0] as { revisionId: string }).revisionId = newEntityId();
      return result;
    };
    await expect(
      f.authority.withBindingCommitGuard(sealed, action, { newAdmission: true })
    ).rejects.toThrow('binding_digest_drift');
    if (mode === 'replace-tools' || mode === 'options') expect(action).not.toHaveBeenCalled();
    if (mode !== 'task-binding') expect(sealed).toEqual(before);
  }
);

it.each(['execute', 'invoke'] as const)(
  'protects source-only native target consumption through %s',
  async (lane) => {
    const f = fixture();
    const sealed = await f.resolve();
    const { run } = await claim(sealed, 'agenda.events.read');
    let calls = 0;
    const consume = async () => {
      calls++;
      return { calls };
    };
    const target: ExecutionTarget = {
      ...f.deps.targets[0]!,
      describeCapability: (id) =>
        id === 'agenda.events.read'
          ? { id, version: '1', sideEffect: 'none', inputSchema: { type: 'object' }, run: consume }
          : null,
      execute: async (command) => {
        if (lane === 'invoke') throw new Error('must use original invokeTool');
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'succeeded',
          output: await consume(),
          effectReport: { sideEffect: 'none', completed: true }
        };
      },
      ...(lane === 'invoke' ? { invokeTool: consume } : {})
    };
    const base = { target, capabilityId: 'agenda.events.read', runFor: async () => run };
    const [missing] = defineNativeTargetToolDefinitions(base);
    const [guarded] = defineNativeTargetToolDefinitions({
      ...base,
      withBindingCommitGuard: f.authority.withBindingCommitGuard.bind(f.authority)
    });
    const context = {
      callId: newEntityId(),
      signal: new AbortController().signal,
      agent: { id: newEntityId() }
    } as unknown as Parameters<NonNullable<ToolDefinition['execute']>>[1];
    await expect(missing!.execute!({}, context)).rejects.toThrow(
      'application_source_commit_guard_unavailable'
    );
    expect(calls).toBe(0);
    expect(await guarded!.execute!({}, context)).toEqual({ calls: 1 });
    f.setCurrent([{ ...f.current()[0]!, revisionId: newEntityId() }]);
    expect(await guarded!.execute!({}, context)).toEqual({ calls: 2 });
    f.revoke();
    await expect(guarded!.execute!({}, context)).rejects.toThrow('source_revoked');
    expect(calls).toBe(2);
  }
);

it.each(['valid', 'reservation', 'revoked'] as const)(
  'retains source-only pins through original Session child admission (%s)',
  async (change) => {
    const f = await ledgerFixture(true);
    const runs = await SqliteRunStore.open(f.db, {
      sessions: new PgMirroringSessionLedgerQueries(f.db)
    });
    const sessions = await openSqliteSessionStore(f.db);
    const admission = localSessionAdmission(f.db, localAdmissionRunPort(f.db));
    const execution = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs: new AgentRunService({
        ...f.options,
        store: runs,
        defaultExecutionKind: () => 'harness'
      }),
      runStore: runs,
      workspaceId: principal.workspaceId,
      nativeTools: ['agenda.events.read'],
      session: { store: sessions, admission }
    });
    const service = new SessionService({ store: sessions, admission, execution });
    const scope = f.deps.scope;
    const actor: SessionActorRef = {
      type: 'human',
      id: principal.subject.id,
      authorityCeiling: { tenantId: principal.tenantId, workspaceId: principal.workspaceId }
    };
    const draft = await service.createDraft(scope.tenantId, actor);
    const accepted = await service.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: 'Source binding protocol'
    });
    expect(accepted).toMatchObject({ ok: true });
    if (!accepted.ok) throw new Error('Session refused');
    const session = (await sessions.getSession(scope, accepted.sessionId))!;
    const parent = (await runs.getRun(session.mainRunId!))!;
    expect(parent.binding?.tools[0]?.applicationSources).toEqual(f.current());
    f.setCurrent([{ ...f.current()[0]!, revisionId: newEntityId() }]);
    const preflight = await execution.preflight({
      idempotencyKey: newEntityId(),
      prompt: 'Child',
      actor,
      plugins: [],
      sessionId: session.id,
      parentRunId: parent.id
    });
    expect(preflight).toMatchObject({ ok: true });
    if (!preflight.ok) throw new Error(preflight.reason);
    if (change === 'reservation') {
      await f.db.query('CREATE TABLE parent_binding_target(id TEXT NOT NULL)');
      await f.db.query('INSERT INTO parent_binding_target VALUES (?)', [parent.id]);
      await f.db.query(
        "CREATE TRIGGER invalidate_source_child AFTER INSERT ON agent_runs BEGIN UPDATE agent_runs SET usage=json_remove(usage,'$.childBudgets') WHERE id IN (SELECT id FROM parent_binding_target); END"
      );
    }
    if (change === 'revoked') f.revoke();
    const inputId = newEntityId();
    const child = execution.submitRun({
      idempotencyKey: 'delegation:' + inputId,
      inputId,
      sessionId: session.id,
      parentRunId: parent.id,
      runRole: 'child',
      kind: 'advance',
      prompt: 'Child',
      stopEpoch: session.stopEpoch,
      actor: {
        ...actor,
        authorityCeiling: {
          ...(actor.authorityCeiling as Record<string, unknown>),
          executionBinding: preflight.executionBinding
        }
      }
    });
    if (change === 'valid') {
      expect(await child).toMatchObject({ outcome: 'created' });
      const rows = (await f.db.query('SELECT id FROM agent_runs WHERE id<>?', [parent.id])).rows;
      expect(rows).toHaveLength(1);
      expect((await runs.getRun(String(rows[0]!.id)))?.binding?.tools).toEqual(
        parent.binding?.tools
      );
    } else {
      if (change === 'reservation')
        await expect(child).rejects.toMatchObject({ code: 'engine_expectation_failed' });
      else
        await expect(child).resolves.toMatchObject({
          outcome: 'deferred',
          reason: 'missing_service'
        });
      expect((await f.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(1);
      expect((await runs.getRun(parent.id))?.binding).toEqual(parent.binding);
    }
  }
);
