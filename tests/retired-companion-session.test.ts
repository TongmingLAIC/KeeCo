import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  isBindingIntact,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunStore,
  SqliteRunStore
} from '@keeco/agent-runtime';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  SessionContextService,
  SessionGoalContinuation,
  SessionService,
  migrateSqliteSessions,
  type SessionAdmissionRunPort
} from '@keeco/session';
import { PRINCIPAL, echoCapability, makeAuthority } from './execution-binding/fixtures.js';
import { unmigratedSessionStore } from './helpers/unmigrated-session-store.js';
import { localSessionAdmission } from './helpers/local-stores.js';

const idle: SessionAdmissionRunPort = {
  ownsExecution: async () => true,
  liveRootExists: async () => false,
  targetRun: async () => null,
  liveRunIds: async () => [],
  latestMainlineStatus: async () => null,
  liveRootRun: async () => null,
  mainlineRun: async () => null,
  liveRuns: async () => [],
  inputRun: async () => null,
  sessionHasLiveRuns: async () => false
};

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A session row as a version 7 host stored it. */
function insertLegacySession(
  database: SqliteDatabase,
  input: { sessionId: string; tenantId: string; ownerId: string; at: number }
) {
  return database.query(
    `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at)
     VALUES (?,?,?,?,'legacy conversation',?,?)`,
    [input.sessionId, input.tenantId, newEntityId(), input.ownerId, input.at, input.at]
  );
}

async function openStore() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-retired-companion-'));
  roots.push(root);
  const database = await SqliteDatabase.open(join(root, 'owner.db'));
  const store = unmigratedSessionStore(database);
  await migrateSqliteSessions(database);
  await SqliteRunStore.open(database);
  return { database, store };
}

it('treats a reserved personal-companion session as an ordinary session', async () => {
  const { database, store } = await openStore();
  const tenantId = newEntityId();
  const workspaceId = newEntityId();
  const ownerId = newEntityId();
  const sessionId = newEntityId();
  const otherId = newEntityId();
  const now = new Date('2026-11-29T08:00:00.000Z');
  const scope = { tenantId, workspaceId };
  const created = await store.createSession({
    sessionId,
    tenantId,
    workspaceId,
    ownerType: 'human',
    ownerId,
    title: '考拉',
    now
  });
  await store.createSession({
    sessionId: otherId,
    tenantId,
    workspaceId,
    ownerType: 'human',
    ownerId,
    title: 'ordinary',
    now
  });
  await database.query(
    `INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id, created_at)
     VALUES (?, 'personal-companion', ?, ?, ?)`,
    [tenantId, ownerId, sessionId, now.toISOString()]
  );
  const greetingEventId = newEntityId();
  const handoffTarget = newEntityId();
  await store.appendEvents({ tenantId }, sessionId, [
    {
      eventId: greetingEventId,
      type: 'personal-companion.greeting-requested',
      source: { kind: 'personal-companion', id: sessionId, eventId: greetingEventId },
      actor: { type: 'service', id: sessionId },
      payload: {
        text: '早上好',
        token: `companion-greeting:${greetingEventId}`,
        afterInputSeq: 0
      },
      occurredAt: now
    },
    {
      eventId: newEntityId(),
      type: 'personal-companion.handoff',
      source: { kind: 'personal-companion.handoff', id: sessionId, eventId: handoffTarget },
      actor: { type: 'human', id: ownerId },
      payload: { sessionId: handoffTarget },
      occurredAt: now
    }
  ]);
  const greetingInputId = newEntityId();
  const greetingCeiling = { trigger: 'companion-greeting', tenantId, userId: ownerId };
  await database.query(
    `INSERT INTO session_inputs
      (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,
       content,attachment_version_ids,status,created_at,updated_at)
     VALUES (?,?,?,?, 'service', ?,?,?,?, '[]', 'accepted', ?, ?)`,
    [
      greetingInputId,
      sessionId,
      tenantId,
      1,
      sessionId,
      JSON.stringify(greetingCeiling),
      'advance',
      JSON.stringify({ text: '早上好' }),
      now.toISOString(),
      now.toISOString()
    ]
  );
  await database.query('UPDATE sessions SET next_input_seq=2 WHERE id=?', [sessionId]);
  await store.appendEvents({ tenantId }, sessionId, [
    {
      eventId: `input:${greetingInputId}:accepted`,
      type: 'input.accepted',
      source: { kind: 'session', id: sessionId, eventId: `input:${greetingInputId}:accepted` },
      actor: { type: 'service', id: sessionId },
      itemId: `input:${greetingInputId}`,
      payload: {
        inputId: greetingInputId,
        inputSeq: 1,
        kind: 'advance',
        origin: 'companion-greeting',
        text: '早上好'
      },
      occurredAt: now
    }
  ]);

  const listed = await store.listSessions(scope, ownerId);
  expect(listed.sessions.map((session) => session.id).sort()).toEqual([otherId, sessionId].sort());
  const timeline = await store.listEvents({ tenantId }, sessionId, { limit: 20 });
  expect(timeline.events.map((event) => event.type)).toEqual([
    'personal-companion.greeting-requested',
    'personal-companion.handoff',
    'input.accepted'
  ]);

  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store,
    admission: localSessionAdmission(database, idle),
    runs: { getRun: async () => null }
  });
  const snapshot = await context.buildSnapshot({ tenantId }, sessionId);
  expect(JSON.stringify(snapshot)).not.toContain('早上好');

  const seen: { sessionId?: string; actor?: { authorityCeiling?: unknown } }[] = [];
  const service = new SessionService({
    store,
    admission: localSessionAdmission(database, idle),
    execution: {
      preflight: async (input) => {
        seen.push(input);
        return { ok: true };
      },
      submitRun: async (input) => {
        const runId = newEntityId();
        await insertLedgerRun(database, input.sessionId, runId);
        return { outcome: 'created', runId };
      },
      cancelRun: async () => true
    }
  });
  const actor = { type: 'human' as const, id: ownerId };
  const submit = async (id: string) => {
    const draft = await service.createDraft(tenantId, actor);
    return service.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      sessionId: id,
      kind: 'advance',
      text: '普通的下一句'
    });
  };
  const admitted = await submit(sessionId);
  const ordinary = await submit(otherId);
  expect(admitted.ok).toBe(true);
  expect(ordinary.ok).toBe(true);
  expect(seen).toHaveLength(2);
  expect(JSON.stringify(seen[0]?.actor?.authorityCeiling ?? {})).not.toContain('companionPolicy');
  expect(JSON.stringify(seen[1]?.actor?.authorityCeiling ?? {})).not.toContain('companionPolicy');
  const comparable = (input: (typeof seen)[number]) => {
    const copy = structuredClone(input) as { sessionId?: string; idempotencyKey?: string };
    delete copy.sessionId;
    delete copy.idempotencyKey;
    return copy;
  };
  expect(comparable(seen[0]!)).toEqual(comparable(seen[1]!));

  const archived = await store.setLifecycle(
    { tenantId },
    sessionId,
    'archived',
    created.revision,
    new Date()
  );
  expect(archived.outcome).toBe('updated');

  const principal: ExecutionPrincipal = PRINCIPAL;
  const fixture = makeAuthority();
  const tools = ['project.files.read', 'session.delegate'];
  for (const capability of tools) fixture.target.register({ ...echoCapability, id: capability });
  const runStore = {
    getRun: async () => null,
    revalidateSessionRun: async () => ({ ok: true })
  } satisfies Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs: fixture.service,
    workspaceId: principal.workspaceId,
    nativeTools: tools,
    defaultSessionPlugins: async () => [],
    resolveAgent: async (_tenantId, agentId) => ({ agentId, installationId: newEntityId() }),
    messages: {
      reconcile: async () => {},
      getMessage: async () => null,
      getCall: async () => null,
      recoverableEffects: async () => true
    },
    runStore
  });
  const request = {
    idempotencyKey: 'retired-companion',
    kind: 'advance' as const,
    prompt: 'inspect',
    plugins: [] as const,
    actor: { type: 'human' as const, id: principal.subject.id, authorityCeiling: principal }
  };
  const reserved = await port.preflight({ ...request, sessionId });
  const plain = await port.preflight({
    ...request,
    idempotencyKey: 'ordinary',
    sessionId: otherId
  });
  if (!reserved.ok) throw new Error(reserved.reason);
  if (!plain.ok) throw new Error(plain.reason);
  const reservedBinding = reserved.executionBinding as ExecutionBinding;
  const plainBinding = plain.executionBinding as ExecutionBinding;
  expect(isBindingIntact(reservedBinding)).toBe(true);
  expect(reservedBinding.tools.map((tool) => tool.capability).sort()).toEqual(
    plainBinding.tools.map((tool) => tool.capability).sort()
  );
  expect(JSON.stringify(reservedBinding)).not.toContain('companionPolicy');
  await database.close();
});

it('stops only active or paused goals stamped with the retired companion policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-companion-goal-migration-'));
  roots.push(root);
  const database = await SqliteDatabase.open(join(root, 'owner.db'));
  const migrate = database.migrate.bind(database);
  const legacy = vi
    .spyOn(database, 'migrate')
    .mockImplementation(async (domain, version, steps) => {
      if (domain !== 'sessions' || version <= 7) await migrate(domain, version, steps);
    });
  const store = unmigratedSessionStore(database);
  await migrateSqliteSessions(database);
  legacy.mockRestore();
  const tenantId = newEntityId();
  const sessionId = newEntityId();
  const now = Date.now();
  await insertLegacySession(database, { sessionId, tenantId, ownerId: newEntityId(), at: now });
  const stamp = JSON.stringify({
    principalId: 'owner',
    companionPolicy: { accountId: 'account', revision: 1 }
  });
  const insert = async (id: string, status: string, authorization: string | null) => {
    await database.query(
      `INSERT INTO session_goals
        (id,session_id,tenant_id,revision,objective,status,next_wake,stop_epoch,authorization,attention,created_at,updated_at)
       VALUES (?,?,?,0,?,?,?,0,?,NULL,?,?)`,
      [id, sessionId, tenantId, id, status, now, authorization, now, now]
    );
  };
  await insert('stamped-active', 'active', stamp);
  await insert('stamped-paused', 'paused', stamp);
  await insert('stamped-complete', 'complete', stamp);
  await insert('stamped-null', 'active', JSON.stringify({ companionPolicy: null }));
  await insert('plain-active', 'active', JSON.stringify({ principalId: 'owner' }));
  await migrateSqliteSessions(database);
  const rows = await database.query(
    'SELECT id,status,next_wake,attention FROM session_goals ORDER BY id'
  );
  const byId = Object.fromEntries(rows.rows.map((row) => [row['id'], row]));
  expect(byId['stamped-active']).toMatchObject({
    status: 'stopped',
    next_wake: null,
    attention: null
  });
  expect(byId['stamped-paused']).toMatchObject({
    status: 'stopped',
    next_wake: null,
    attention: null
  });
  expect(byId['stamped-complete']?.['status']).toBe('complete');
  expect(byId['stamped-null']?.['status']).toBe('active');
  expect(byId['plain-active']?.['status']).toBe('active');
  expect(byId['plain-active']?.['next_wake']).toBe(new Date(now).toISOString());

  const empty = await mkdtemp(join(tmpdir(), 'keeco-companion-goal-none-'));
  roots.push(empty);
  const none = await SqliteDatabase.open(join(empty, 'owner.db'));
  await migrateSqliteSessions(none);
  await migrateSqliteSessions(none);
  expect(
    (await none.query("SELECT version FROM keeco_schema_versions WHERE domain='sessions'"))
      .rows[0]?.['version']
  ).toBe(18);
  expect((await none.query('SELECT id FROM session_goals')).rows).toEqual([]);

  const service = new SessionService({
    store,
    admission: localSessionAdmission(database, idle),
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'created', runId: newEntityId() }),
      cancelRun: async () => true
    }
  });
  const engine = new SessionGoalContinuation({ store, goals: store, sessions: service });
  const goal = await store.getGoal({ tenantId }, sessionId, 'stamped-active');
  expect(goal?.authorization).toEqual(JSON.parse(stamp));
  const woke = await engine.wakeOne({ tenantId }, sessionId, goal!, new Date(now + 1));
  expect(woke).toMatchObject({ outcome: 'skipped_lifecycle' });
  await database.close();
  await none.close();
});

it('rejects undelivered Kee inputs and greetings, including in a paused queue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-companion-input-migration-'));
  roots.push(root);
  const database = await SqliteDatabase.open(join(root, 'owner.db'));
  const migrate = database.migrate.bind(database);
  const legacy = vi
    .spyOn(database, 'migrate')
    .mockImplementation(async (domain, version, steps) => {
      if (domain !== 'sessions' || version <= 7) await migrate(domain, version, steps);
    });
  const store = unmigratedSessionStore(database);
  try {
    await migrateSqliteSessions(database);
    legacy.mockRestore();
    // Use the original v8 step bytes to check compatibility with an existing database.
    await migrate('sessions', 8, [
      {
        sql: `UPDATE session_goals
            SET status='stopped', next_wake=NULL, attention=NULL, revision=revision+1,
                updated_at=CAST(strftime('%s','now') AS INTEGER) * 1000
            WHERE status IN ('active','paused')
              AND json_valid(authorization)
              AND json_type(authorization, '$.companionPolicy') IS NOT NULL
              AND json_type(authorization, '$.companionPolicy') != 'null'`
      }
    ]);
    const tenantId = newEntityId();
    const sessionId = newEntityId();
    const ownerId = newEntityId();
    const now = new Date();
    await insertLegacySession(database, { sessionId, tenantId, ownerId, at: now.getTime() });
    await database.query('UPDATE sessions SET dispatch_paused=1 WHERE id=?', [sessionId]);

    const stamp = JSON.stringify({ companionPolicy: { ownerId, revision: 1 } });
    const greeting = JSON.stringify({ trigger: 'companion-greeting' });
    const policyReason = 'companion_policy_retired';
    const greetingReason = 'companion_greeting_retired';
    const inputs = [
      { kind: 'queue', status: 'queued', ceiling: stamp, reason: policyReason },
      { kind: 'advance', status: 'accepted', ceiling: stamp, reason: policyReason },
      { kind: 'steer', status: 'accepted', ceiling: stamp, reason: policyReason },
      { kind: 'queue', status: 'attached', ceiling: stamp, reason: policyReason },
      { kind: 'queue', status: 'queued', ceiling: '{}' },
      { kind: 'context', status: 'attached', ceiling: stamp },
      { kind: 'advance', status: 'runtime_received', ceiling: stamp },
      { kind: 'advance', status: 'processed', ceiling: stamp },
      ...['queued', 'accepted', 'attached', 'processed'].map((status) => ({
        kind: 'advance',
        status,
        ceiling: greeting,
        actorType: 'service',
        reason: status === 'processed' ? undefined : greetingReason
      })),
      { kind: 'advance', status: 'queued', ceiling: greeting },
      {
        kind: 'queue',
        status: 'queued',
        ceiling: JSON.stringify({ trigger: 'meeting-research' }),
        actorType: 'service'
      }
    ].map((input) => ({ actorType: 'human', ...input, id: newEntityId() }));
    for (const [index, input] of inputs.entries()) {
      await database.query(
        `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,
           content,attachment_version_ids,status,created_at,updated_at)
         VALUES (?,?,?,?, ?,?,?,?,?, '[]', ?,?,?)`,
        [
          input.id,
          sessionId,
          tenantId,
          index + 1,
          input.actorType,
          input.actorType === 'service' ? sessionId : ownerId,
          input.ceiling,
          input.kind,
          JSON.stringify({ text: 'keep ' + input.id }),
          input.status,
          now.getTime(),
          now.getTime()
        ]
      );
    }

    await migrateSqliteSessions(database);
    await migrateSqliteSessions(database);
    const rows = (
      await database.query(
        'SELECT id,status,blocked_reason,content,authority_ceiling FROM session_inputs ORDER BY input_seq'
      )
    ).rows;
    expect(rows).toEqual(
      inputs.map((input) => ({
        id: input.id,
        status: input.reason ? 'rejected' : input.status,
        blocked_reason: input.reason ?? null,
        content: JSON.stringify({ text: 'keep ' + input.id }),
        authority_ceiling: input.ceiling
      }))
    );
    expect((await store.getSession({ tenantId }, sessionId))?.dispatchPaused).toBe(true);
  } finally {
    legacy.mockRestore();
    await database.close();
  }
});
