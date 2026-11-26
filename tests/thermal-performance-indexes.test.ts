import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactService,
  FsBlobStore,
  ResumableMaterialTransfer,
  MaterialTransfer,
  SqliteArtifactMetaStore,
  SqliteArtifactReferenceIndex
} from '@keeco/artifacts';
import { SqliteAutomationStore } from '@keeco/automation';
import { newEntityId } from '@keeco/ids';
import { HumanDecisions, SqliteHumanDecisions, TrustedServiceOwner } from '@keeco/plugin-platform';
import { migratePluginResources } from '@keeco/plugin-platform/resources';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SqliteBudgetReservations } from '@keeco/quota';
import { SqliteSessionStore } from '@keeco/session/portable';
import { SqliteDatabase } from '@keeco/storage';
import { registerKeeSync } from '../apps/api/src/kee/sync.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function tempDb(name = 'authority.sqlite') {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-thermal-indexes-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, name));
  cleanups.push(() => db.close());
  return { dir, db };
}

type QueryCall = Parameters<SqliteDatabase['query']>;

async function explainDetails(db: SqliteDatabase, sql: string, params?: QueryCall[1]) {
  const rows = (await db.query(`EXPLAIN QUERY PLAN ${sql}`, params)).rows;
  return rows.map((row) => String(row['detail'] ?? '')).join(' | ');
}

async function explainCaptured(db: SqliteDatabase, calls: QueryCall[], fragment: string) {
  const query = calls.find(([sql]) => sql.includes(fragment));
  if (!query) throw new Error(`Expected a production query containing: ${fragment}`);
  return explainDetails(db, ...query);
}

function deepJson() {
  let nested: object = {};
  for (let depth = 0; depth < 1200; depth++) nested = { nested };
  return nested;
}

async function deepenAutomationFacts(
  db: SqliteDatabase,
  table: 'automation_tasks' | 'automation_runs',
  id: string,
  overrides: Record<string, unknown> = {}
) {
  const { rows } = await db.query(`SELECT facts FROM ${table} WHERE id=?`, [id]);
  const facts = JSON.parse(String(rows[0]?.facts)) as Record<string, unknown>;
  await db.query(`UPDATE ${table} SET facts=? WHERE id=?`, [
    JSON.stringify({ ...facts, ...overrides, legacyFacts: deepJson() }),
    id
  ]);
}

describe('Phase 2 storage & scheduler forward-only SQLite and PG indexes', () => {
  it('refuses to initialize a local-owner decision store without migrations', async () => {
    const { db } = await tempDb();
    const decisions = new HumanDecisions(
      {
        query: db.query.bind(db),
        transaction: db.transaction.bind(db),
        coordinate: db.coordinate.bind(db)
      },
      { getRun: vi.fn(), revalidateSessionRun: vi.fn() },
      undefined,
      'local-owner'
    );
    await expect(decisions.initialize()).rejects.toThrow('decision_owner_migration_unavailable');
  });

  it('installs forward-only SQLite indexes and EXPLAIN QUERY PLAN matches production SQL queries', async () => {
    const { dir, db } = await tempDb();
    await ensureTestLocalOwner(db);

    const budgets = new SqliteBudgetReservations(db);
    await budgets.initialize();
    const runs = await SqliteRunStore.open(db);
    const decisions = new SqliteHumanDecisions(db, runs);
    await decisions.initialize();
    await TrustedServiceOwner.open(db, {
      publisher: () => null,
      read: async () => new Uint8Array(),
      ports: () => ({}),
      service: () => ({}) as ReturnType<Parameters<typeof TrustedServiceOwner.open>[1]['service']>,
      authorizeRun: async () => false
    });
    await migratePluginResources(db);
    const app = Fastify();
    cleanups.push(() => app.close());
    await registerKeeSync(
      app,
      db,
      {} as Parameters<typeof registerKeeSync>[2],
      {} as Parameters<typeof registerKeeSync>[3],
      {
        current: async () => null,
        memory: {} as Parameters<typeof registerKeeSync>[4]['memory'],
        cloud: {} as Parameters<typeof registerKeeSync>[4]['cloud'],
        canRead: async () => false
      }
    );

    const meta = new SqliteArtifactMetaStore(db);
    await meta.initialize();
    const refs = new SqliteArtifactReferenceIndex(db);
    await refs.initialize();
    const artifacts = new ArtifactService(meta, new FsBlobStore(join(dir, 'objects')));
    const materials = new MaterialTransfer(artifacts, refs, {
      review: async () => ({ allowed: true, disposition: 'fixed-copy' })
    });
    const transfers = new ResumableMaterialTransfer(db, join(dir, 'staging'), materials);
    await transfers.initialize();

    expect(
      Number(
        (
          await db.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='resource-budgets'"
          )
        ).rows[0]?.['version']
      )
    ).toBe(3);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='trusted-service'"))
          .rows[0]?.['version']
      )
    ).toBe(2);
    expect(
      Number(
        (
          await db.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='kee-session-sync'"
          )
        ).rows[0]?.['version']
      )
    ).toBe(4);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='agent-runtime'"))
          .rows[0]?.['version']
      )
    ).toBe(6);
    expect(
      Number(
        (
          await db.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='material-resumable'"
          )
        ).rows[0]?.['version']
      )
    ).toBe(2);

    // Unused indexes from earlier revisions stay dropped.
    const indexNames = (
      await db.query("SELECT name FROM sqlite_schema WHERE type='index'")
    ).rows.map((r) => String(r['name']));
    expect(indexNames).not.toContain('resource_budget_reservations_active_unsettled_idx');
    expect(indexNames).not.toContain('material_transfers_terminal_state_idx');

    // Exact SQL from SqliteBudgetReservations.pending()
    expect(
      await explainDetails(
        db,
        `SELECT id,tenant_id AS tenantId,bucket,amount,request_id AS requestId
         FROM resource_budget_reservations WHERE settled=0 ORDER BY expires_at,id LIMIT ?`,
        [100]
      )
    ).toContain('resource_budget_reservations_unsettled_idx');
    expect(
      (
        await db.query(
          "SELECT version, checksum FROM keeco_domain_migrations WHERE domain='human-decisions'"
        )
      ).rows
    ).toEqual([{ version: 1, checksum: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    const decisionQueries = vi.spyOn(db, 'query');
    await decisions.expire();
    const expiryPlan = await explainCaptured(
      db,
      decisionQueries.mock.calls,
      'UPDATE human_decision_requests'
    );
    decisionQueries.mockRestore();
    expect(expiryPlan).toContain('human_decision_status_expiry');
    expect(
      await explainDetails(
        db,
        `SELECT s.run_id, s.pin FROM trusted_service_runs s
         LEFT JOIN agent_runs r ON r.id=s.run_id
         WHERE s.closed=0 AND (r.id IS NULL OR r.status IN ('succeeded','failed','canceled')) LIMIT 100`
      )
    ).toContain('trusted_service_runs_open_idx');
    expect(
      await explainDetails(
        db,
        'SELECT definition_json FROM plugin_resource_external_uploads WHERE job_id=? AND path=? ORDER BY id DESC',
        ['j1', 'plugin.json']
      )
    ).toContain('plugin_resource_external_uploads_job_path_idx');

    // Exact SQL from registerKeeSync tick() including ORDER BY rowid
    const keeSyncPlan = await explainDetails(
      db,
      `SELECT id FROM kee_sync_subscriptions WHERE owner_id=? AND status<>'stopped' ORDER BY rowid`,
      ['o1']
    );
    expect(keeSyncPlan).toContain('kee_sync_subscriptions_owner_status_idx');
    expect(keeSyncPlan).not.toContain('TEMP B-TREE');

    const runQueries = vi.spyOn(db, 'query');
    expect(await runs.listActiveRunIds(10)).toEqual([]);
    const activeRunPlan = await explainCaptured(
      db,
      runQueries.mock.calls,
      'SELECT id FROM agent_runs'
    );
    runQueries.mockRestore();
    expect(activeRunPlan).toContain('agent_runs_active_status_idx');
    expect(activeRunPlan).toContain('execution_scope=?');
    expect(activeRunPlan).not.toContain('TEMP B-TREE');

    expect(
      await explainDetails(
        db,
        `SELECT id,owner_id FROM material_transfers WHERE expires_at<=? AND state NOT IN ('committed','aborted')`,
        [new Date().toISOString()]
      )
    ).toContain('material_transfers_active_expires_idx');

    const pgSql = await readFile(
      new URL('../migrations/0426_thermal_performance_indexes.sql', import.meta.url),
      'utf8'
    );
    for (const indexName of [
      'resource_budget_reservations_unsettled_idx',
      'human_decision_status_expiry_idx',
      'plugin_resource_external_uploads_job_path_idx',
      'agent_runs_active_status_idx'
    ]) {
      expect(pgSql).toContain(indexName);
    }
    for (const excluded of [
      'resource_budget_reservations_active_unsettled_idx',
      'session_controls_outcome_idx',
      'session_delegations_active_scope_idx',
      'connection_auth_attempts_pending_scan_idx'
    ]) {
      expect(pgSql).not.toContain(excluded);
    }
  });

  it('installs the material expiry index outside the historical owner migration receipt', async () => {
    const { dir, db } = await tempDb();
    await ensureTestLocalOwner(db);
    const refs = new SqliteArtifactReferenceIndex(db);
    const artifacts = new ArtifactService(
      new SqliteArtifactMetaStore(db),
      new FsBlobStore(join(dir, 'objects'))
    );
    const materials = new MaterialTransfer(artifacts, refs, {
      review: async () => ({ allowed: true, disposition: 'fixed-copy' })
    });
    const transfers = new ResumableMaterialTransfer(db, join(dir, 'staging'), materials);
    await transfers.initialize();

    const ownerReceipt = () =>
      db.query(
        "SELECT evidence FROM host_owner_migration_receipts WHERE domain='material_transfers'"
      );
    const { rows } = await ownerReceipt();
    const evidence = String(rows[0]?.evidence);
    expect(evidence).not.toContain('material_transfers_active_expires_idx');
    expect(JSON.parse(evidence).statements).toHaveLength(10);
    expect(
      (
        await db.query(
          "SELECT version FROM keeco_schema_versions WHERE domain='material-resumable'"
        )
      ).rows
    ).toEqual([{ version: 2 }]);
    expect(
      (
        await db.query(
          "SELECT name FROM sqlite_schema WHERE type='index' AND name='material_transfers_active_expires_idx'"
        )
      ).rows
    ).toEqual([{ name: 'material_transfers_active_expires_idx' }]);

    await transfers.initialize();
    expect((await ownerReceipt()).rows).toEqual(rows);
  });

  it('serializes concurrent opens of a v5 run store', async () => {
    const { db } = await tempDb();
    const migrate = db.migrate.bind(db);
    const migration = vi.spyOn(db, 'migrate').mockImplementation((domain, version, statements) => {
      // Use the real migration declarations to build a v5 database.
      if (domain === 'agent-runtime' && version === 6) return Promise.resolve();
      return migrate(domain, version, statements);
    });
    try {
      await SqliteRunStore.open(db);
    } finally {
      migration.mockRestore();
    }
    const version = () =>
      db.query("SELECT version FROM keeco_schema_versions WHERE domain='agent-runtime'");
    expect((await version()).rows).toEqual([{ version: 5 }]);

    const upgrades = vi.spyOn(db, 'migrate');
    const stores = await Promise.all([SqliteRunStore.open(db), SqliteRunStore.open(db)]);
    expect(await Promise.all(stores.map((store) => store.listActiveRunIds(10)))).toEqual([[], []]);
    expect((await version()).rows).toEqual([{ version: 6 }]);
    expect(upgrades.mock.calls.map(([, version]) => version)).toEqual([5, 6, 6]);
  });

  it('uses partial expression indexes in production automation queries', async () => {
    const { db } = await tempDb();
    let now = new Date('2026-11-24T00:00:00.000Z');
    const store = await SqliteAutomationStore.open(db, { now: () => now });
    expect(
      (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='automation'")).rows
    ).toEqual([{ version: 2 }]);

    const queries = vi.spyOn(db, 'query');
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const agentId = newEntityId();
    const task = await store.write(actor, {
      name: 'Digest',
      prompt: 'Run',
      agentId,
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    const changeTask = await store.write(actor, {
      name: 'Watch',
      prompt: 'Run',
      agentId,
      enabled: true,
      schedule: { kind: 'change', source: 'test', resource: 'document' }
    });
    expect(await store.watched()).toMatchObject([{ id: changeTask.id }]);
    expect(await store.observeChange(changeTask, 'initial')).toBe(false);

    now = new Date(task.nextDueAt!);
    const dueStart = queries.mock.calls.length;
    expect(await store.materializeDue(25)).toBe(1);
    const [utcQuery, legacyQuery, fallbackQuery] = queries.mock.calls.slice(dueStart);
    const duePlan = await explainDetails(db, ...utcQuery!);
    expect(duePlan).toContain('automation_tasks_due_idx');
    expect(duePlan).not.toContain('TEMP B-TREE');
    expect(await explainDetails(db, ...legacyQuery!)).toContain('automation_tasks_legacy_due_idx');
    const taskFallbackPlan = await explainDetails(db, ...fallbackQuery!);
    expect(taskFallbackPlan).toContain('automation_tasks_non_sql_json_idx');
    expect(taskFallbackPlan).not.toContain('TEMP B-TREE');

    expect(await store.inFlight(actor, task.id)).toEqual([]);
    const work = await store.claim(60_000);
    expect(work).not.toBeNull();
    expect(await store.savePrepared(work!, { ok: true })).toBe(true);
    expect(await store.started(work!, newEntityId())).toBe(true);
    const running = await store.claim(60_000);
    expect(running?.run.id).toBe(work!.run.id);
    expect(await store.finish(running!, 'succeeded')).toBe(true);
    expect(await store.settleCanceling(work!.run.id, 'Already finished')).toBe(false);
    await store.setEnabled(actor, task.id, false);

    const calls = [...queries.mock.calls];
    for (const [fragment, index] of [
      ['AND id > ?', 'automation_tasks_change_idx'],
      ["'$.leaseUntil'", 'automation_runs_active_idx'],
      ["'$.attempts'", 'automation_runs_task_active_idx'],
      ["'$.run.agentExecutionId'", 'automation_runs_task_active_idx'],
      ['SELECT 1 FROM automation_runs', 'automation_runs_task_active_idx']
    ] as const) {
      const plan = await explainCaptured(db, calls, fragment);
      expect(plan).toContain(index);
      expect(plan).not.toContain('TEMP B-TREE');
    }

    for (const query of calls.filter(([sql]) => sql.includes('FROM automation_runs WHERE id=?'))) {
      expect(await explainDetails(db, ...query)).toContain(
        'SEARCH automation_runs USING INDEX sqlite_autoindex_automation_runs_1 (id=?)'
      );
    }

    queries.mockClear();
    expect(await store.claim(60_000)).toBeNull();
    expect(queries.mock.calls).toHaveLength(2);
    const fallbackPlan = await explainCaptured(
      db,
      queries.mock.calls,
      'WHERE NOT json_valid(facts)'
    );
    expect(fallbackPlan).toContain('automation_runs_non_sql_json_idx');
    expect(fallbackPlan).not.toContain('TEMP B-TREE');
  });

  it('merges deep change tasks into watched pages in ID order', async () => {
    const { db } = await tempDb();
    const store = await SqliteAutomationStore.open(db);
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const input = {
      name: 'Watch',
      prompt: 'Run',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'change' as const, source: 'test', resource: 'document' }
    };
    const deep = await store.write(actor, input);
    const shallow = await store.write(actor, input);
    const paused = await store.write(actor, { ...input, enabled: false });
    await deepenAutomationFacts(db, 'automation_tasks', deep.id);
    await deepenAutomationFacts(db, 'automation_tasks', paused.id);

    const [first, second] = [deep.id, shallow.id].sort();
    const queries = vi.spyOn(db, 'query');
    expect(await store.watched(1)).toMatchObject([{ id: first }]);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).toContain('UNION ALL');
    expect(await store.watched(1, first)).toMatchObject([{ id: second }]);
    expect(await store.watched(1, second)).toEqual([]);
  });

  it('lists enabled deep tasks for their owner before applying the limit', async () => {
    const { db } = await tempDb();
    let now = new Date('2026-11-24T00:00:00.000Z');
    const store = await SqliteAutomationStore.open(db, { now: () => now });
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const input = {
      name: 'Watch',
      prompt: 'Run',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'change' as const, source: 'test', resource: 'document' }
    };
    const shallow = await store.write(actor, input);
    now = new Date('2026-11-24T00:01:00.000Z');
    const deep = await store.write(actor, input);
    const paused = await store.write(actor, { ...input, enabled: false });
    const other = await store.write({ ...actor, userId: newEntityId() }, input);
    for (const task of [deep, paused, other]) {
      await deepenAutomationFacts(db, 'automation_tasks', task.id);
    }

    const queries = vi.spyOn(db, 'query');
    expect(await store.list(actor, 1, false)).toMatchObject([{ id: deep.id }]);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).toContain('UNION ALL');
    expect(await store.list(actor, 20, false)).toMatchObject([{ id: deep.id }, { id: shallow.id }]);
  });

  it.each(['paused', 'deleted'])(
    'skips deep unstarted runs when the task is %s',
    async (action) => {
      const { db } = await tempDb();
      const store = await SqliteAutomationStore.open(db, {
        now: () => new Date('2026-11-24T00:00:00.000Z')
      });
      const actor = { tenantId: newEntityId(), userId: newEntityId() };
      const task = await store.write(actor, {
        name: 'Watch',
        prompt: 'Run',
        agentId: newEntityId(),
        enabled: true,
        schedule: { kind: 'change', source: 'test', resource: 'document', initialCursor: 'old' }
      });
      expect(await store.observeChange(task, 'new')).toBe(true);
      const [run] = await store.listRuns(actor, task.id);
      await deepenAutomationFacts(db, 'automation_runs', run!.id);

      if (action === 'paused') await store.setEnabled(actor, task.id, false);
      else await store.delete(actor, task.id);

      expect(await store.listRuns(actor, task.id)).toMatchObject([
        { id: run!.id, status: 'skipped', reason: `task_${action}` }
      ]);
    }
  );

  it('claims deep runs with null availability but not with missing availability', async () => {
    const { db } = await tempDb();
    const store = await SqliteAutomationStore.open(db, {
      now: () => new Date('2026-11-24T00:00:00.000Z')
    });
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const agentId = newEntityId();
    const createRun = async (availableAt: number | null | undefined) => {
      const task = await store.write(actor, {
        name: 'Watch',
        prompt: 'Run',
        agentId,
        enabled: true,
        schedule: { kind: 'change', source: 'test', resource: 'document', initialCursor: 'old' }
      });
      expect(await store.observeChange(task, 'new')).toBe(true);
      const [run] = await store.listRuns(actor, task.id);
      await deepenAutomationFacts(db, 'automation_runs', run!.id, { availableAt });
      return run!.id;
    };

    await createRun(undefined);
    expect(await store.claim()).toBeNull();
    const claimableId = await createRun(null);
    const work = await store.claim();
    expect(work?.run.id).toBe(claimableId);
    expect(await store.finish(work!, 'skipped')).toBe(true);
    expect(await store.claim()).toBeNull();
  });

  it('reclaims a deeply prepared run in queue order and keeps its session metadata', async () => {
    const { db } = await tempDb();
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const agentId = newEntityId();
    let now = new Date('2026-11-24T00:00:00.000Z');
    const store = await SqliteAutomationStore.open(db, { now: () => now });
    const watch = await store.write(actor, {
      name: 'Watch',
      prompt: 'Run',
      agentId,
      enabled: true,
      schedule: { kind: 'change', source: 'test', resource: 'document', initialCursor: 'old' }
    });
    const scheduled = await store.write(actor, {
      name: 'Scheduled',
      prompt: 'Run',
      agentId,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-24T00:00:01.000Z' }
    });
    expect(await store.observeChange(watch, 'changed')).toBe(true);
    const work = await store.claim(60_000);
    expect(work?.run.taskId).toBe(watch.id);
    const prepared = { submission: { prompt: 'Run' }, nested: deepJson() };
    expect(await store.savePrepared(work!, prepared)).toBe(true);
    expect(await store.started(work!, newEntityId())).toBe(true);
    expect(
      (
        await db.query('SELECT json_valid(facts) AS valid FROM automation_runs WHERE id=?', [
          work!.run.id
        ])
      ).rows
    ).toEqual([{ valid: 0 }]);

    now = new Date(scheduled.nextDueAt!);
    expect(await store.materializeDue()).toBe(1);
    const reclaimed = await store.claim(60_000);
    expect(reclaimed?.run.id).toBe(work!.run.id);
    expect(reclaimed?.run.status).toBe('running');
    expect(reclaimed?.attempts).toBe(2);
    expect(JSON.stringify(reclaimed?.prepared)).toBe(JSON.stringify(prepared));
    expect((await store.claim(60_000))?.run.taskId).toBe(scheduled.id);
    expect((await store.inFlight(actor, watch.id)).map((run) => run.id)).toEqual([work!.run.id]);
    expect(await store.observeChange(watch, 'changed-again')).toBe(false);

    const sessions = new SqliteSessionStore(db, { bindSessionRun: vi.fn() });
    await sessions.initialize();
    const sessionId = newEntityId();
    await db.query(
      `INSERT INTO sessions(id, tenant_id, workspace_id, owner_id, title, created_at, updated_at)
       VALUES(?,?,?,?,?,0,0)`,
      [sessionId, actor.tenantId, newEntityId(), actor.userId, prepared.submission.prompt]
    );
    await db.query("INSERT INTO session_aliases VALUES(?,'agent-execution',?,?,0)", [
      actor.tenantId,
      work!.run.id,
      sessionId
    ]);
    expect(await store.sessionMetadata(actor, [sessionId])).toEqual({
      [sessionId]: { scheduledTask: true, scheduledAt: work!.run.scheduledAt, title: watch.name }
    });
    expect(await store.finish(reclaimed!, 'succeeded')).toBe(true);
  });

  it('upgrades a v1 automation DB with malformed JSON and preserves NULL/missing-field/date edge parity', async () => {
    const { db } = await tempDb('automation-edges.sqlite');
    await db.migrate('automation', 1, [
      {
        sql: `CREATE TABLE automation_tasks(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, facts TEXT NOT NULL);
      CREATE TABLE automation_runs(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES automation_tasks(id), tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, scheduled_at TEXT NOT NULL, facts TEXT NOT NULL, UNIQUE(task_id,scheduled_at));
      CREATE INDEX automation_runs_owner ON automation_runs(tenant_id,owner_user_id);
      CREATE TABLE automation_write_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,request_digest TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES automation_tasks(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));`,
        script: true
      }
    ]);

    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const baseInput = {
      name: 'Edge task',
      prompt: 'Run',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'once' as const, runAt: '2026-11-23T00:00:00.000Z' }
    };
    const utc = '2026-11-24T00:00:00.000Z';
    const offset = '2026-11-24T01:00:00.000+09:00';
    async function seedTask(nextDueAt: string | null, deep = false) {
      const id = newEntityId();
      await db.query('INSERT INTO automation_tasks VALUES(?,?,?,?)', [
        id,
        actor.tenantId,
        actor.userId,
        JSON.stringify({
          ...baseInput,
          id,
          tenantId: actor.tenantId,
          ownerUserId: actor.userId,
          version: 1,
          definitionDigest: 'd1',
          nextDueAt,
          lastRunAt: null,
          createdAt: utc,
          updatedAt: utc,
          deleted: false,
          ...(deep ? { legacyFacts: deepJson() } : {})
        })
      ]);
      return id;
    }

    const intactTaskId = await seedTask(null);
    const utcTaskId = await seedTask(utc);
    const offsetTaskId = await seedTask(offset);
    const deepDueAt = '2026-11-24T02:00:00.000+09:00';
    const deepTaskId = await seedTask(deepDueAt, true);
    for (const invalid of ['now', '12:30:00', '!', '2026-00-24T00:00:00.000Z']) {
      await seedTask(invalid);
    }
    await db.query('INSERT INTO automation_tasks VALUES(?,?,?,?)', [
      'corrupt-task',
      actor.tenantId,
      actor.userId,
      '{corrupt'
    ]);
    const corruptRunId = newEntityId();
    await db.query('INSERT INTO automation_runs VALUES(?,?,?,?,?,?)', [
      corruptRunId,
      intactTaskId,
      actor.tenantId,
      actor.userId,
      utc,
      '{corrupt'
    ]);

    const store = await SqliteAutomationStore.open(db, { now: () => new Date(utc) });
    expect((await store.get(actor, intactTaskId)).id).toBe(intactTaskId);

    const sessions = new SqliteSessionStore(db, { bindSessionRun: vi.fn() });
    await sessions.initialize();
    const sessionId = newEntityId();
    await db.query(
      `INSERT INTO sessions(id, tenant_id, workspace_id, owner_id, created_at, updated_at)
       VALUES(?,?,?,?,0,0)`,
      [sessionId, actor.tenantId, newEntityId(), actor.userId]
    );
    await db.query("INSERT INTO session_aliases VALUES(?,'agent-execution',?,?,0)", [
      actor.tenantId,
      corruptRunId,
      sessionId
    ]);
    expect(await store.sessionMetadata(actor, [sessionId])).toEqual({
      [sessionId]: { scheduledTask: true, scheduledAt: utc }
    });

    // The offset cursor is earlier as an instant, but the UTC string sorts first.
    expect(Date.parse(offset)).toBeLessThan(Date.parse(utc));
    expect(utc.localeCompare(offset)).toBeLessThan(0);
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, utcTaskId)).toMatchObject([{ scheduledAt: utc }]);
    expect(await store.listRuns(actor, offsetTaskId)).toEqual([]);
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, offsetTaskId)).toMatchObject([{ scheduledAt: offset }]);
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, deepTaskId)).toMatchObject([{ scheduledAt: deepDueAt }]);
    expect(await store.materializeDue(1)).toBe(0);

    // Clear the due runs before checking claim and inFlight parity.
    for (let i = 0; i < 3; i++) {
      const claimed = await store.claim(60_000);
      expect(claimed).not.toBeNull();
      expect(await store.finish(claimed!, 'skipped')).toBe(true);
    }

    const missingLeaseRunId = newEntityId();
    const nullAvailRunId = newEntityId();
    const missingExecRunId = newEntityId();

    await db.query('INSERT INTO automation_runs VALUES(?,?,?,?,?,?)', [
      missingLeaseRunId,
      intactTaskId,
      actor.tenantId,
      actor.userId,
      '2026-11-24T00:01:00.000Z',
      JSON.stringify({
        run: {
          id: missingLeaseRunId,
          tenantId: actor.tenantId,
          ownerUserId: actor.userId,
          taskId: intactTaskId,
          status: 'pending',
          scheduledAt: '2026-11-24T00:01:00.000Z',
          startedAt: null,
          finishedAt: null,
          agentExecutionId: null,
          reason: null,
          createdAt: '2026-11-24T00:01:00.000Z'
        },
        input: baseInput,
        prepared: null,
        fence: 0,
        attempts: 0,
        availableAt: 0
      })
    ]);
    await db.query('INSERT INTO automation_runs VALUES(?,?,?,?,?,?)', [
      nullAvailRunId,
      intactTaskId,
      actor.tenantId,
      actor.userId,
      '2026-11-24T00:02:00.000Z',
      JSON.stringify({
        run: {
          id: nullAvailRunId,
          tenantId: actor.tenantId,
          ownerUserId: actor.userId,
          taskId: intactTaskId,
          status: 'pending',
          scheduledAt: '2026-11-24T00:02:00.000Z',
          startedAt: null,
          finishedAt: null,
          agentExecutionId: null,
          reason: null,
          createdAt: '2026-11-24T00:02:00.000Z'
        },
        input: baseInput,
        prepared: null,
        fence: 0,
        attempts: 0,
        leaseUntil: null,
        availableAt: null
      })
    ]);
    await db.query('INSERT INTO automation_runs VALUES(?,?,?,?,?,?)', [
      missingExecRunId,
      intactTaskId,
      actor.tenantId,
      actor.userId,
      '2026-11-24T00:03:00.000Z',
      JSON.stringify({
        run: {
          id: missingExecRunId,
          tenantId: actor.tenantId,
          ownerUserId: actor.userId,
          taskId: intactTaskId,
          status: 'running',
          scheduledAt: '2026-11-24T00:03:00.000Z',
          startedAt: '2026-11-24T00:03:00.000Z',
          finishedAt: null,
          reason: null,
          createdAt: '2026-11-24T00:03:00.000Z'
        },
        input: baseInput,
        prepared: { ok: true },
        fence: 1,
        attempts: 1,
        leaseUntil: null,
        availableAt: 100
      })
    ]);

    // Missing leaseUntil is ignored; availableAt: null is claimed first; missing agentExecutionId passes inFlight !== null.
    const claimedNullAvail = await store.claim(60_000);
    expect(claimedNullAvail?.run.id).toBe(nullAvailRunId);
    expect((await store.inFlight(actor, intactTaskId)).map((r) => r.id)).toEqual([
      missingExecRunId
    ]);
    expect((await store.claim(60_000))?.run.id).toBe(missingExecRunId);
    expect(await store.claim(60_000)).toBeNull();
  });

  it('sets PostgreSQL migration statement_timeout and extends SQLite migration deadline beyond requestDeadlineMs', async () => {
    const pgSql = await readFile(
      new URL('../migrations/0426_thermal_performance_indexes.sql', import.meta.url),
      'utf8'
    );
    expect(pgSql).toMatch(/SET LOCAL statement_timeout = '5min';/);

    const dir = await mkdtemp(join(tmpdir(), 'keeco-migration-deadline-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(dir, 'deadline.sqlite'), {
      requestDeadlineMs: 30,
      migrationDeadlineMs: 5000
    });
    cleanups.push(() => db.close());

    await db.migrate('deadline-test', 1, [
      {
        sql: `CREATE TABLE deadline_rows AS
              WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000)
              SELECT sum(x) AS total FROM cnt`
      }
    ]);
    expect(
      (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='deadline-test'"))
        .rows[0]?.['version']
    ).toBe(1);
    await expect(
      db.query(
        'WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1500000) SELECT sum(x) AS total FROM cnt'
      )
    ).rejects.toThrow('sqlite_request_deadline');
  });
});
