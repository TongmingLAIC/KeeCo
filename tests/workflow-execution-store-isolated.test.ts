import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import {
  SqliteDatabase,
  createPool,
  postgresEngine,
  schemaMismatches,
  sqliteEngine
} from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { WorkflowRunReconciler } from '../packages/execution-plane/src/harness/workflow-run-reconciler.js';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  PgWorkflowRuntime,
  SqlWorkflowExecutionStore,
  openSqliteWorkflowExecutionStore,
  workflowExecutionsTable,
  type WorkflowExecutionStore,
  type CreateWorkflowExecution
} from '@keeco/execution-plane';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';
import { SqlModelCatalogStore } from '@keeco/model-gateway';

// Queue persistence and CAS fixtures only. No model substitute and no claimed workflow execution success.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync(testDatabaseConfigPath) ? it.skip : it;
  test(`${driver}: execution delivery convergence, concurrent claims, fencing, cancellation and recovery`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-queue-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    try {
      let store: WorkflowExecutionStore, second: WorkflowExecutionStore;
      let db: SqliteDatabase | undefined;
      let pool: ReturnType<typeof createPool> | undefined;
      if (driver === 'sqlite') {
        db = await SqliteDatabase.open(join(root, 'queue.sqlite'));
        cleanup.push(() => db!.close());
        const sqlite = await openSqliteWorkflowExecutionStore(db);
        store = sqlite;
        second = await openSqliteWorkflowExecutionStore(db);
      } else {
        const config = await loadConfig(testDatabaseConfigPath);
        if (!config.database) throw new Error('Isolated TEST database required');
        const schema = `workflow_queue_${randomBytes(6).toString('hex')}`;
        pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        cleanup.push(async () => {
          await dropTestSchema(pool!, schema);
          await pool!.end();
        });
        await migrateTestSchema(pool, schema);
        store = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
        second = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
      }
      const tenantId = newEntityId(),
        parentRunId = newEntityId();
      const input: CreateWorkflowExecution = {
        tenantId,
        workflowId: newEntityId(),
        runtimeAuthority: 'production',
        runtimeRevisionId: newEntityId(),
        runtimeRevisionDigest: 'sha256:' + '1'.repeat(64),
        workflowPlanDigest: 'sha256:' + '2'.repeat(64),
        triggerId: 'manual',
        triggerKind: 'manual',
        createdBy: newEntityId(),
        input: { a: 1, b: ['value'] },
        deliveryKey: 'same-request',
        parentRunId
      };
      const replies = await Promise.all(
        Array.from({ length: 8 }, (_, index) => (index % 2 ? store : second).create(input))
      );
      expect(replies.filter((reply) => reply.created)).toHaveLength(1);
      expect(new Set(replies.map((reply) => reply.execution.id)).size).toBe(1);
      const original = replies[0]!.execution;
      expect(original.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect((await store.create({ ...input, input: { b: ['value'], a: 1 } })).execution.id).toBe(
        original.id
      );
      await expect(store.create({ ...input, input: { a: 2 } })).rejects.toMatchObject({
        code: 'workflow_execution_idempotency_conflict'
      });
      await expect(store.create({ ...input, createdBy: newEntityId() })).rejects.toMatchObject({
        code: 'workflow_execution_idempotency_conflict'
      });
      expect(await store.get(newEntityId(), original.id)).toBeNull();
      expect(await store.requestCancel(newEntityId(), original.id)).toBeNull();
      expect(
        await store.settle({
          tenantId,
          id: original.id,
          expectedVersion: original.version,
          status: 'succeeded'
        })
      ).toBe(false);
      const peer = await store.create({ ...input, tenantId: newEntityId() });
      expect(peer.execution.id).not.toBe(original.id);
      for (let index = 0; index < 24; index++)
        await store.create({ ...input, deliveryKey: 'parallel-' + index });
      expect(await store.countSubtasks(tenantId, parentRunId)).toBe(25);
      const time = new Date();
      const claims = (
        await Promise.all([
          store.claimPending({ workerId: 'first', now: time, staleClaimMs: 1000, limit: 20 }),
          second.claimPending({ workerId: 'second', now: time, staleClaimMs: 1000, limit: 20 })
        ])
      ).flat();
      expect(claims).toHaveLength(26);
      expect(new Set(claims.map((row) => row.id)).size).toBe(26);
      expect(
        await store.claimPending({ workerId: 'third', now: time, staleClaimMs: 1000, limit: 20 })
      ).toEqual([]);
      for (const claim of claims)
        expect(
          await store.finishClaim(claim, { status: 'failed', failureCode: 'storage-fixture' })
        ).toBe(true);

      const pending = await store.create({ ...input, deliveryKey: 'recovery' });
      const firstClaim = (
        await store.claimPending({ workerId: 'owner', now: time, staleClaimMs: 1000, limit: 10 })
      )[0]!;
      expect(firstClaim.id).toBe(pending.execution.id);
      const recovered = (
        await second.claimPending({
          workerId: 'recovery-owner',
          now: new Date(time.getTime() + 1001),
          staleClaimMs: 1000,
          limit: 10
        })
      )[0]!;
      expect(await store.attachRun(firstClaim, newEntityId())).toBe(false);
      expect(
        await store.finishClaim(firstClaim, { status: 'failed', failureCode: 'stale-worker' })
      ).toBe(false);
      const runId = newEntityId();
      expect(await second.attachRun(recovered, runId)).toBe(true);
      expect(await second.attachRun(recovered, newEntityId())).toBe(false);
      expect(await second.finishClaim(recovered, { status: 'failed' })).toBe(false);
      const attached = (await store.get(tenantId, recovered.id))!;
      const cancellation = (await store.requestCancel(tenantId, recovered.id))!;
      expect((await second.requestCancel(tenantId, recovered.id))!.version).toBe(
        cancellation.version
      );
      expect(
        await store.settle({
          tenantId,
          id: recovered.id,
          expectedVersion: attached.version,
          status: 'succeeded'
        })
      ).toBe(false);
      expect((await store.listCancellationRequests(10)).map((row) => row.id)).toEqual([
        recovered.id
      ]);
      expect(
        await store.settle({
          tenantId,
          id: recovered.id,
          expectedVersion: cancellation.version,
          status: 'cancelled'
        })
      ).toBe(true);
      expect(await store.requestCancel(tenantId, recovered.id)).toBeNull();
      expect(await store.listActive(10)).toEqual([]);
      expect(
        await store.settle({
          tenantId,
          id: recovered.id,
          expectedVersion: cancellation.version + 1,
          status: 'succeeded'
        })
      ).toBe(false);
      for (let i = 0; i < 3; i++) await store.create({ ...input, deliveryKey: 'cancel-' + i });
      const waiting = await store.claimPending({
        workerId: 'cancel',
        now: time,
        staleClaimMs: 1000,
        limit: 3
      });
      expect(waiting).toHaveLength(3);
      for (const claim of waiting) {
        expect(await store.attachRun(claim, newEntityId())).toBe(true);
        await store.requestCancel(tenantId, claim.id);
      }
      const ordered = await store.listCancellationRequests(3);
      const cancelledRuns: string[] = [];
      const fault = new WorkflowRunReconciler(store, { getRun: async () => null }, async (id) => {
        if (id === ordered[0]!.agentRunId) throw new Error('cancellation write failed');
        cancelledRuns.push(id);
      });
      await expect(fault.propagateCancels()).rejects.toThrow('cancellation write failed');
      expect(cancelledRuns.splice(0)).toEqual(ordered.slice(1).map((row) => row.agentRunId));
      const reconciler = new WorkflowRunReconciler(
        store,
        { getRun: async () => null },
        async (id) => cancelledRuns.push(id)
      );
      await reconciler.propagateCancels(2);
      await reconciler.propagateCancels(2);
      expect(cancelledRuns).toEqual(ordered.map((row) => row.agentRunId));
      await reconciler.propagateCancels(1);
      expect(cancelledRuns[3]).toBe(ordered[0]!.agentRunId);
      for (const row of ordered)
        expect(
          await store.settle({
            tenantId,
            id: row.id,
            expectedVersion: row.version,
            status: 'cancelled'
          })
        ).toBe(true);
      if (db) {
        await db.close();
        db = await SqliteDatabase.open(join(root, 'queue.sqlite'));
        const reopened = await openSqliteWorkflowExecutionStore(db);
        expect((await reopened.get(tenantId, recovered.id))?.status).toBe('cancelled');
        expect((await reopened.create(input)).execution.id).toBe(original.id);
      }
      if (pool) {
        const cancelled = await store.create({ ...input, deliveryKey: 'cancel-before-start' });
        await store.requestCancel(tenantId, cancelled.execution.id);
        const runtime = new PgWorkflowRuntime({
          pool,
          models: new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
            preferences: { owner: 'account' }
          }),
          runs: new PgRunStore(pool),
          workerId: 'cancel-owner',
          workspaceId: newEntityId()
        });
        // No service is bound: this must finish the queued cancellation without submitting a run.
        await runtime.pump();
        expect((await store.get(tenantId, cancelled.execution.id))?.status).toBe('cancelled');
        expect(
          (await pool.query('SELECT count(*)::int AS count FROM agent_runs')).rows[0].count
        ).toBe(0);
        const foreignScope = await store.create({ ...input, deliveryKey: 'other-service' });
        await pool.query('UPDATE workflow_executions SET execution_scope=$2 WHERE id=$1', [
          foreignScope.execution.id,
          'other-service'
        ]);
        expect(
          await store.claimPending({
            workerId: 'local-service',
            now: new Date(),
            staleClaimMs: 1000,
            limit: 10
          })
        ).toEqual([]);
      }
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 180000);
}

// Per-workflow execution tallies for the workflow list (`usage`). Active counts
// non-terminal rows (pending/running); failed counts terminal failures.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync(testDatabaseConfigPath) ? it.skip : it;
  test(`${driver}: tallies executions per workflow`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-usage-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    try {
      let store: WorkflowExecutionStore;
      let db: SqliteDatabase | undefined;
      let pool: ReturnType<typeof createPool> | undefined;
      if (driver === 'sqlite') {
        db = await SqliteDatabase.open(join(root, 'usage.sqlite'));
        cleanup.push(() => db!.close());
        const sqlite = await openSqliteWorkflowExecutionStore(db);
        store = sqlite;
      } else {
        const config = await loadConfig(testDatabaseConfigPath);
        if (!config.database) throw new Error('Isolated TEST database required');
        const schema = `workflow_usage_${randomBytes(6).toString('hex')}`;
        pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        cleanup.push(async () => {
          await dropTestSchema(pool!, schema);
          await pool!.end();
        });
        await migrateTestSchema(pool, schema);
        store = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
      }
      const tenantId = newEntityId();
      const workflowA = newEntityId();
      const workflowB = newEntityId();
      const absent = newEntityId();
      const base: CreateWorkflowExecution = {
        tenantId,
        workflowId: workflowA,
        runtimeAuthority: 'production',
        runtimeRevisionId: newEntityId(),
        runtimeRevisionDigest: 'sha256:' + '1'.repeat(64),
        workflowPlanDigest: 'sha256:' + '2'.repeat(64),
        triggerId: 'manual',
        triggerKind: 'manual',
        createdBy: newEntityId(),
        input: { a: 1 }
      };
      // Workflow A: one active (pending), one failed, one succeeded. `settle`
      // requires a claimed run, so the test drives terminal status directly at
      // the storage layer — this test exercises the tally, not settlement.
      await store.create({ ...base, deliveryKey: 'a-active' });
      const failed = (await store.create({ ...base, deliveryKey: 'a-failed' })).execution;
      const succeeded = (await store.create({ ...base, deliveryKey: 'a-ok' })).execution;
      if (db) {
        await db.query('UPDATE workflow_executions SET status=? WHERE id=?', ['failed', failed.id]);
        await db.query('UPDATE workflow_executions SET status=? WHERE id=?', [
          'succeeded',
          succeeded.id
        ]);
      } else {
        await pool!.query('UPDATE workflow_executions SET status=$2 WHERE id=$1', [
          failed.id,
          'failed'
        ]);
        await pool!.query('UPDATE workflow_executions SET status=$2 WHERE id=$1', [
          succeeded.id,
          'succeeded'
        ]);
      }
      // Workflow B: a single active execution.
      await store.create({ ...base, workflowId: workflowB, deliveryKey: 'b-active' });
      const usage = await store.usageByWorkflow(tenantId, [workflowA, workflowB, absent]);
      expect(usage.get(workflowA)).toEqual({ total: 3, failed: 1, active: 1 });
      expect(usage.get(workflowB)).toEqual({ total: 1, failed: 0, active: 1 });
      // Ids with no executions are absent, not zeroed.
      expect(usage.has(absent)).toBe(false);
      // An empty id list short-circuits without a query.
      expect((await store.usageByWorkflow(tenantId, [])).size).toBe(0);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 180000);
}

it('sqlite: keeps executions recorded before the shared schema and reopens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-legacy-'));
  let db = await SqliteDatabase.open(join(root, 'legacy.sqlite'));
  try {
    await db.migrate('workflow-executions', 1, [
      {
        sql: `CREATE TABLE workflow_executions (id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,
          runtime_authority TEXT NOT NULL,runtime_revision_id TEXT NOT NULL,runtime_revision_digest TEXT NOT NULL,
          workflow_plan_digest TEXT NOT NULL,trigger_id TEXT NOT NULL,trigger_kind TEXT NOT NULL,created_by TEXT NOT NULL,
          input TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',agent_run_id TEXT NOT NULL DEFAULT '',claimed_at TEXT,
          claimed_by TEXT NOT NULL DEFAULT '',cancel_requested_at TEXT,failure_code TEXT NOT NULL DEFAULT '',output TEXT,
          output_digest TEXT NOT NULL DEFAULT '',delivery_key TEXT NOT NULL DEFAULT '',parent_run_id TEXT NOT NULL DEFAULT '',
          version INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`
      }
    ]);
    await db.migrate('workflow-executions', 2, [
      {
        sql: 'CREATE INDEX IF NOT EXISTS workflow_executions_owner_page ON workflow_executions(tenant_id,created_by,created_at DESC,id DESC)'
      }
    ]);
    const tenantId = newEntityId(),
      id = newEntityId();
    await db.query(
      `INSERT INTO workflow_executions (id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,
        workflow_plan_digest,trigger_id,trigger_kind,created_by,input,output,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        tenantId,
        'workflow',
        'production',
        'revision',
        'digest',
        'plan',
        'manual',
        'manual',
        'owner',
        '"text input"',
        null,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      ]
    );
    for (const _open of ['upgraded', 'reopened']) {
      const store = await openSqliteWorkflowExecutionStore(db);
      expect(await schemaMismatches(sqliteEngine(db), workflowExecutionsTable)).toEqual([]);
      expect(await store.get(tenantId, id)).toMatchObject({
        id,
        input: 'text input',
        output: null,
        deadline: null,
        status: 'pending'
      });
      await db.close();
      db = await SqliteDatabase.open(join(root, 'legacy.sqlite'));
    }
    const store = await openSqliteWorkflowExecutionStore(db);
    const [claim] = await store.claimPending({ workerId: 'worker', staleClaimMs: 1000, limit: 1 });
    expect(claim?.id).toBe(id);
    expect(await store.attachRun(claim!, newEntityId())).toBe(true);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
