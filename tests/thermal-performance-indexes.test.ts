import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactService,
  FsBlobStore,
  ResumableMaterialTransfer,
  MaterialTransfer,
  SqlArtifactMetaStore,
  openSqliteArtifactReferenceIndex,
  SqlArtifactReferenceIndex,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { openSqliteAutomationStore } from '@keeco/automation';
import { newEntityId } from '@keeco/ids';
import { HumanDecisions, TrustedServiceOwner } from '@keeco/plugin-platform';
import { migratePluginResources } from '@keeco/plugin-platform/resources';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteBudgetReservations } from '@keeco/quota';
import { openSqliteSessionStore } from '@keeco/session/portable';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  let firstError: unknown;
  for (const close of cleanups.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== undefined) throw firstError;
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

describe('Phase 2 storage & scheduler forward-only SQLite and PG indexes', () => {
  it('refuses to initialize a local-owner decision store without migrations', async () => {
    const { db } = await tempDb();
    const decisions = new HumanDecisions(
      sqliteEngine(db),
      { getRun: vi.fn(), revalidateSessionRun: vi.fn() },
      undefined,
      'local-owner'
    );
    await expect(decisions.initialize()).rejects.toThrow('decision_owner_migration_unavailable');
  });

  it('installs forward-only SQLite indexes and EXPLAIN QUERY PLAN matches production SQL queries', async () => {
    const { dir, db } = await tempDb();
    await ensureTestLocalOwner(db);

    await openSqliteBudgetReservations(db);
    const runs = await SqliteRunStore.open(db);
    const decisions = new HumanDecisions(sqliteEngine(db), runs, undefined, 'local-owner', db);
    await decisions.initialize();
    await TrustedServiceOwner.open(db, {
      publisher: () => null,
      read: async () => new Uint8Array(),
      ports: () => ({}),
      service: () => ({}) as ReturnType<Parameters<typeof TrustedServiceOwner.open>[1]['service']>,
      authorizeRun: async () => false
    });
    await migratePluginResources(db);

    const meta = await openSqliteArtifactMetaStore(db);
    const refs = await openSqliteArtifactReferenceIndex(db);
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
    ).toBe(4);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='trusted-service'"))
          .rows[0]?.['version']
      )
    ).toBe(2);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='agent-runtime'"))
          .rows[0]?.['version']
      )
    ).toBe(11);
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

    // Exact SQL from SqlBudgetReservations.pending()
    const pendingPlan = await explainDetails(
      db,
      'SELECT id,tenant_id,bucket,amount,request_id FROM resource_budget_reservations WHERE NOT settled ORDER BY expires_at,id LIMIT ?',
      [100]
    );
    expect(pendingPlan).toContain('resource_budget_reservations_unsettled_idx');
    expect(pendingPlan).not.toContain('TEMP B-TREE');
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
    const refs = new SqlArtifactReferenceIndex(sqliteEngine(db));
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(sqliteEngine(db)),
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
      if (domain === 'agent-runtime' && version > 5) return Promise.resolve();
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
    expect((await version()).rows).toEqual([{ version: 11 }]);
    expect(upgrades.mock.calls.map(([, version]) => version)).toEqual([5, 6, 7, 8, 9, 10, 11, 11]);
  });

  it('uses automation indexes in production queries', async () => {
    const { db } = await tempDb();
    let now = new Date('2026-11-24T00:00:00.000Z');
    const store = await openSqliteAutomationStore(db, { now: () => now });
    expect(
      (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='automation'")).rows
    ).toEqual([{ version: 5 }]);

    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const agentId = newEntityId();
    const task = await store.write(actor, {
      name: 'Digest',
      prompt: 'Run',
      agentId,
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    now = new Date(task.nextDueAt!);
    expect(await store.materializeDue(25)).toBe(1);

    const queries = vi.spyOn(db, 'query');
    const work = await store.claim(60_000);
    expect(work).not.toBeNull();
    expect(await store.listRuns(actor)).toHaveLength(1);
    expect(await store.list(actor)).toHaveLength(1);
    const calls = [...queries.mock.calls];
    for (const [fragment, index] of [
      ['ORDER BY available_at,id', 'automation_runs_available'],
      [
        'FROM automation_runs WHERE tenant_id=? AND owner_user_id=?',
        'automation_runs_owner_created'
      ],
      [
        'FROM automation_tasks WHERE tenant_id=? AND owner_user_id=?',
        'automation_tasks_owner_created'
      ]
    ] as const) {
      const plan = await explainCaptured(db, calls, fragment);
      expect(plan).toContain(index);
      expect(plan).not.toContain('TEMP B-TREE');
    }
  });

  it('reclaims a deeply prepared run in queue order and keeps its session metadata', async () => {
    const { db } = await tempDb();
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const agentId = newEntityId();
    let now = new Date('2026-11-24T00:00:00.000Z');
    const store = await openSqliteAutomationStore(db, { now: () => now });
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

    await openSqliteSessionStore(db);
    const sessionId = newEntityId();
    await db.query(
      `INSERT INTO sessions(id, tenant_id, workspace_id, owner_id, title, created_at, updated_at)
       VALUES(?,?,?,?,?,'1970-01-01T00:00:00.000Z','1970-01-01T00:00:00.000Z')`,
      [sessionId, actor.tenantId, newEntityId(), actor.userId, prepared.submission.prompt]
    );
    await db.query(
      "INSERT INTO session_aliases VALUES(?,'agent-execution',?,?,'1970-01-01T00:00:00.000Z')",
      [actor.tenantId, work!.run.id, sessionId]
    );
    expect(await store.sessionMetadata(actor, [sessionId])).toEqual({
      [sessionId]: {
        scheduledTask: true,
        scheduledAt: work!.run.scheduledAt,
        title: watch.name,
        scheduledTaskId: watch.id,
        scheduledTaskName: watch.name
      }
    });
    expect(await store.finish(reclaimed!, 'succeeded')).toBe(true);
  });

  it('converts a v1 automation DB in place, keeping unreadable records held', async () => {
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
    const legacyRun = (
      id: string,
      scheduledAt: string,
      extra: Record<string, unknown>,
      run: Record<string, unknown> = {}
    ) =>
      JSON.stringify({
        run: {
          id,
          tenantId: actor.tenantId,
          ownerUserId: actor.userId,
          taskId: intactTaskId,
          status: 'pending',
          scheduledAt,
          startedAt: null,
          finishedAt: null,
          agentExecutionId: null,
          reason: null,
          createdAt: scheduledAt,
          ...run
        },
        input: baseInput,
        prepared: null,
        fence: 0,
        attempts: 0,
        leaseUntil: null,
        ...extra
      });

    const intactTaskId = await seedTask(null);
    const utcTaskId = await seedTask(utc);
    const offsetTaskId = await seedTask(offset);
    const deepTaskId = await seedTask('2026-11-24T02:00:00.000+09:00', true);
    const invalidTaskIds: string[] = [];
    for (const invalid of ['now', '12:30:00', '!', '2026-00-24T00:00:00.000Z'])
      invalidTaskIds.push(await seedTask(invalid));
    await db.query('INSERT INTO automation_tasks VALUES(?,?,?,?)', [
      'corrupt-task',
      actor.tenantId,
      actor.userId,
      '{corrupt'
    ]);
    const insertRun = (id: string, scheduledAt: string, facts: string) =>
      db.query('INSERT INTO automation_runs VALUES(?,?,?,?,?,?)', [
        id,
        intactTaskId,
        actor.tenantId,
        actor.userId,
        scheduledAt,
        facts
      ]);
    const corruptRunId = newEntityId();
    await insertRun(corruptRunId, utc, '{corrupt');
    const missingLeaseRunId = newEntityId();
    await insertRun(
      missingLeaseRunId,
      '2026-11-24T00:01:00.000Z',
      JSON.stringify({
        ...JSON.parse(legacyRun(missingLeaseRunId, '2026-11-24T00:01:00.000Z', {})),
        leaseUntil: undefined
      })
    );
    const nullAvailRunId = newEntityId();
    await insertRun(
      nullAvailRunId,
      '2026-11-24T00:02:00.000Z',
      legacyRun(nullAvailRunId, '2026-11-24T00:02:00.000Z', { availableAt: null })
    );
    const deepRunId = newEntityId();
    await insertRun(
      deepRunId,
      '2026-11-24T00:03:00.000Z',
      legacyRun(
        deepRunId,
        '2026-11-24T00:03:00.000Z',
        {
          prepared: { submission: { prompt: 'Run' }, nested: deepJson() },
          fence: 1,
          attempts: 1,
          availableAt: 100
        },
        { status: 'running', startedAt: '2026-11-24T00:03:00.000Z', agentExecutionId: 'execution' }
      )
    );

    await db.query('INSERT INTO automation_write_receipts VALUES(?,?,?,?,?)', [
      actor.tenantId,
      actor.userId,
      'save',
      'request',
      intactTaskId
    ]);

    const store = await openSqliteAutomationStore(db, { now: () => new Date(utc) });
    await openSqliteAutomationStore(db, { now: () => new Date(utc) });
    expect((await store.get(actor, intactTaskId)).id).toBe(intactTaskId);
    expect((await store.findWrite(actor, 'save'))?.id).toBe(intactTaskId);
    expect((await store.get(actor, deepTaskId)).nextDueAt).toBe('2026-11-23T17:00:00.000Z');
    for (const id of invalidTaskIds) expect((await store.get(actor, id)).nextDueAt).toBeNull();
    await expect(store.get(actor, 'corrupt-task')).rejects.toMatchObject({ status: 404 });
    expect(
      (await db.query('SELECT kind, id FROM automation_legacy_records ORDER BY kind, id')).rows
    ).toEqual(
      [
        { kind: 'run', id: corruptRunId },
        { kind: 'run', id: missingLeaseRunId },
        { kind: 'task', id: 'corrupt-task' }
      ].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
    );

    // Due tasks are taken in instant order; legacy offsets become UTC.
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, offsetTaskId)).toMatchObject([
      { scheduledAt: '2026-11-23T16:00:00.000Z' }
    ]);
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, deepTaskId)).toHaveLength(1);
    expect(await store.materializeDue(1)).toBe(1);
    expect(await store.listRuns(actor, utcTaskId)).toMatchObject([{ scheduledAt: utc }]);
    expect(await store.materializeDue(1)).toBe(0);

    // A null availability is claimable at once; the deep run keeps its execution in flight.
    expect((await store.claim(60_000))?.run.id).toBe(nullAvailRunId);
    expect((await store.inFlight(actor, intactTaskId)).map((r) => r.id)).toEqual([deepRunId]);
    const deep = await store.claim(60_000);
    expect(deep?.run.id).toBe(deepRunId);
    expect(deep?.prepared).toMatchObject({ submission: { prompt: 'Run' } });
    expect(
      (await db.query('SELECT status FROM automation_runs WHERE id=?', [deepRunId])).rows
    ).toEqual([{ status: 'running' }]);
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
