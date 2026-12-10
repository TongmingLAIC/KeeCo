import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import {
  SessionService,
  SessionGoalContinuation,
  type SessionAdmissionRunPort,
  type SessionExecutionPort,
  type SessionSqliteDatabase,
  migrateSqliteSessions,
  openSqliteSessionStore
} from '@keeco/session';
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
async function assemble(db: SqliteDatabase, clock: () => Date) {
  const store = await openSqliteSessionStore(db);
  const admission = localSessionAdmission(db, idle);
  const preflight = vi.fn<SessionExecutionPort['preflight']>(async () => ({
    ok: false,
    reason: 'model_not_authorized'
  }));
  await SqliteRunStore.open(db);
  const submitRun = vi.fn(async (input: { sessionId: string }) => {
    const runId = newEntityId();
    await insertLedgerRun(db, input.sessionId, runId, clock());
    return { outcome: 'created' as const, runId };
  });
  const sessions = new SessionService({
    store,
    admission,
    now: clock,
    execution: { preflight, submitRun, cancelRun: async () => true }
  });
  const engine = new SessionGoalContinuation({ store, goals: store, sessions, now: clock });
  return { store, admission, preflight, submitRun, sessions, engine };
}
async function copyPresentColumns(target: SqliteDatabase, sourcePath: string): Promise<void> {
  await target.query('ATTACH DATABASE ? AS source', [sourcePath]);
  try {
    const tables = await target.query(
      "SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'keeco_%' AND name NOT LIKE 'sqlite_%'"
    );
    for (const name of tables.rows.map((row) => String(row['name']))) {
      const present = new Set(
        (await target.query('SELECT name FROM pragma_table_info(?)', [name])).rows.map(
          (row) => row['name']
        )
      );
      const columns = (
        await target.query("SELECT name FROM pragma_table_info(?, 'source')", [name])
      ).rows
        .map((row) => row['name'])
        .filter((column) => present.has(column))
        .map((column) => `"${String(column)}"`)
        .join(',');
      if (columns)
        await target.query(
          `INSERT INTO main."${String(name)}" (${columns}) SELECT ${columns} FROM source."${String(name)}"`
        );
    }
  } finally {
    await target.query('DETACH DATABASE source');
  }
}

it('upgrades an existing goal, preserves refused state over restart, then retries exactly the unconsumed wake', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-goal-attention-'));
  const path = join(root, 'state.db');
  let db = await SqliteDatabase.open(path);
  let clock = Date.now();
  const now = () => new Date(clock);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() },
    actor = { type: 'human' as const, id: newEntityId() };
  try {
    // Apply the frozen v1/v2 schema through the real migration owner. No v3
    // column is created until the upgrade below. The rows are written in a
    // scratch database and only their v2 columns are carried over.
    const legacy: SessionSqliteDatabase = {
      query: db.query.bind(db),
      transaction: db.transaction.bind(db),
      coordinate: db.coordinate.bind(db),
      migrate: (domain, version, sql) =>
        version < 3 ? db.migrate(domain, version, sql) : Promise.resolve()
    };
    await migrateSqliteSessions(legacy);
    const scratchPath = join(root, 'scratch.db');
    const scratch = await SqliteDatabase.open(scratchPath);
    let f = await assemble(scratch, now);
    const draft = await f.sessions.createDraft(scope.tenantId, actor);
    const source = await f.sessions.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      kind: 'context',
      text: '修复项目'
    });
    if (!source.ok) throw Error(source.message);
    const goal = await f.engine.createGoal(scope, source.sessionId, {
      goalId: newEntityId(),
      actor,
      objective: '修复项目',
      now: now(),
      nextWake: now(),
      stopEpoch: 0,
      quota: { maxWakes: 3, maxTokens: 100000, maxElapsedMs: 60000 },
      continuationPolicy: { intervalMs: 1000 },
      execution: {
        modelId: 'selected',
        plugins: [],
        connectors: [],
        attachmentVersionIds: [],
        executionOptions: { approvalMode: 'always_ask' }
      }
    });
    await scratch.close();
    await copyPresentColumns(db, scratchPath);
    expect(
      (await db.query('PRAGMA table_info(session_goals)')).rows.some(
        (row) => row.name === 'attention'
      )
    ).toBe(false);
    f = await assemble(db, now);
    expect(await f.store.getGoal(scope, source.sessionId, goal.id)).toEqual({
      ...goal,
      attention: null
    });
    expect((await f.engine.wakeDue())[0]?.outcome).toBe('submit_refused');
    const paused = (await f.store.getGoal(scope, source.sessionId, goal.id))!;
    expect(paused).toMatchObject({
      status: 'paused',
      nextWake: null,
      quota: goal.quota,
      authorization: goal.authorization,
      attention: {
        kind: 'admission_refused',
        reason: 'model_unavailable',
        occurredAt: now().toISOString()
      }
    });
    const events = (await f.store.listEvents(scope, source.sessionId, { limit: 100 })).events;
    expect(events.filter((event) => event.type === 'goal.updated')).toHaveLength(1);
    expect(events.find((event) => event.type === 'goal.updated')?.payload).toMatchObject({
      status: 'paused',
      attention: paused.attention
    });
    expect(await f.admission.listInputs(scope, source.sessionId)).toHaveLength(1);
    await db.close();
    db = await SqliteDatabase.open(path);
    f = await assemble(db, now);
    clock += 2000;
    expect(await f.store.getGoal(scope, source.sessionId, goal.id)).toEqual(paused);
    expect(await f.engine.wakeDue()).toEqual([]);
    expect(f.preflight).not.toHaveBeenCalled();
    await f.engine.controlGoal(scope, actor, source.sessionId, goal.id, {
      expectedRevision: paused.revision,
      status: 'active'
    });
    f.preflight.mockResolvedValue({ ok: true });
    expect((await f.engine.wakeDue())[0]?.outcome).toBe('woken');
    const current = (await f.store.getGoal(scope, source.sessionId, goal.id))!;
    expect(current.attention).toBeNull();
    expect(current.quota).toEqual(goal.quota);
    expect(current.authorization).toEqual(goal.authorization);
    expect(f.preflight.mock.calls[0]?.[0]).toMatchObject({
      modelId: 'selected',
      idempotencyKey: `session-preflight:goal:${goal.id}:wake:1`,
      executionOptions: { approvalMode: 'always_ask' }
    });
    expect(f.submitRun).toHaveBeenCalledOnce();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('rolls back the pause when its event fails and never persists arbitrary diagnostic text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-goal-attention-cas-'));
  const db = await SqliteDatabase.open(join(root, 'state.db'));
  try {
    const now = () => new Date();
    const f = await assemble(db, now);
    const scope = { tenantId: newEntityId(), workspaceId: newEntityId() },
      actor = { type: 'human' as const, id: newEntityId() };
    const draft = await f.sessions.createDraft(scope.tenantId, actor);
    const source = await f.sessions.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      kind: 'context',
      text: '检查项目'
    });
    if (!source.ok) throw Error(source.message);
    const goal = await f.engine.createGoal(scope, source.sessionId, {
      goalId: newEntityId(),
      actor,
      objective: '检查项目',
      stopEpoch: 0,
      now: now(),
      nextWake: now(),
      quota: { maxWakes: 2 }
    });
    await db.query(
      "CREATE TRIGGER fail_pause BEFORE INSERT ON session_events WHEN NEW.type='goal.updated' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END"
    );
    expect((await f.engine.wakeDue())[0]?.outcome).toBe('error');
    expect(await f.store.getGoal(scope, source.sessionId, goal.id)).toEqual(goal);
    await db.query('DROP TRIGGER fail_pause');
    f.preflight.mockResolvedValue({
      ok: false,
      reason: 'unexpected diagnostic with private fixture detail'
    });
    expect((await f.engine.wakeDue())[0]?.outcome).toBe('submit_refused');
    const current = (await f.store.getGoal(scope, source.sessionId, goal.id))!;
    expect(current.attention?.reason).toBe('execution_unavailable');
    expect(JSON.stringify(current)).not.toContain('private fixture');
    expect(
      JSON.stringify(await f.store.listEvents(scope, source.sessionId, { limit: 100 }))
    ).not.toContain('private fixture');
    expect(f.submitRun).not.toHaveBeenCalled();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
