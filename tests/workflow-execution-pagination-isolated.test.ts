import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  type AgentPlatformStore,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  SqlWorkflowExecutionStore,
  openSqliteWorkflowExecutionStore,
  type WorkflowExecutionStore,
  type CreateWorkflowExecution
} from '@keeco/execution-plane';
import { registerWorkflowExecutionRoutes } from '../apps/api/src/workflow-executions.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

// Actual queue records and HTTP reads in isolated storage. No runtime/model/tool substitute.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: execution pages preserve tied order, filters and owner authority across requests`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-execution-pages-'));
    const app = Fastify();
    let db: SqliteDatabase | undefined;
    let pool: ReturnType<typeof createPool> | undefined;
    let schema: string | undefined;
    try {
      let store: WorkflowExecutionStore;
      let platform: AgentPlatformStore;
      if (driver === 'sqlite') {
        db = await SqliteDatabase.open(join(root, 'queue.sqlite'));
        const sqlite = await openSqliteWorkflowExecutionStore(db);
        store = sqlite;
        platform = await openSqliteAgentPlatformStore(db);
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Isolated TEST database required');
        schema = `workflow_pages_${randomBytes(6).toString('hex')}`;
        pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        await migrate(pool, resolve('migrations'), schema);
        store = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
        platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        });
      }
      const tenantId = newEntityId(),
        userId = newEntityId();
      let actor: { tenantId: string; userId: string } | null = { tenantId, userId };
      let allowed = true;
      registerWorkflowExecutionRoutes(app, {
        executions: store,
        platform,
        resolveActor: () => actor,
        authorize: async () => allowed
      });
      const input: CreateWorkflowExecution = {
        tenantId,
        workflowId: newEntityId(),
        runtimeAuthority: 'debug',
        runtimeRevisionId: newEntityId(),
        runtimeRevisionDigest: 'sha256:' + '1'.repeat(64),
        workflowPlanDigest: 'sha256:' + '2'.repeat(64),
        triggerId: 'manual',
        triggerKind: 'manual',
        createdBy: userId,
        input: 'metadata'
      };
      const ids: string[] = [];
      for (let index = 0; index < 123; index++) ids.push((await store.create(input)).execution.id);
      // Identical times prove ID tie-breaking. PostgreSQL retains precision beyond Date's milliseconds.
      if (pool)
        await pool.query('UPDATE workflow_executions SET created_at=$1 WHERE tenant_id=$2', [
          '2026-10-01T00:00:00.123456Z',
          tenantId
        ]);
      else
        await db!.query('UPDATE workflow_executions SET created_at=? WHERE tenant_id=?', [
          '2026-10-01T00:00:00.123Z',
          tenantId
        ]);
      const foreign = (await store.create({ ...input, createdBy: newEntityId() })).execution;
      const otherTenant = (await store.create({ ...input, tenantId: newEntityId() })).execution;
      const base = '/api/runtime/v1/executions';
      const read = async (query = '') => {
        const response = await app.inject({ method: 'GET', url: base + query });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{
          items: { id: string; status: string }[];
          nextCursor: string | null;
        }>();
      };
      const first = await read('?limit=17');
      expect(first.items).toHaveLength(17);
      const seen = first.items.map((row) => row.id);
      const added = (await store.create(input)).execution;
      let cursor = first.nextCursor;
      while (cursor) {
        const page = await read('?limit=17&cursor=' + cursor);
        expect(page.items.length).toBeGreaterThan(0);
        seen.push(...page.items.map((row) => row.id));
        cursor = page.nextCursor;
      }
      expect(seen).toEqual([...ids].sort().reverse());
      expect(new Set(seen).size).toBe(123);
      expect((await read()).items).toHaveLength(50);
      expect((await read('?limit=100')).items).toHaveLength(100);
      expect((await read()).items[0]!.id).toBe(added.id);
      for (const cursorId of [foreign.id, otherTenant.id, newEntityId()]) {
        expect(
          (await app.inject({ method: 'GET', url: base + '?cursor=' + cursorId })).statusCode
        ).toBe(404);
        expect(await store.listOwned(tenantId, userId, 10, { beforeId: cursorId })).toEqual([]);
      }
      for (const query of [
        'limit=0',
        'limit=101',
        'limit=no',
        'limit=1.5',
        'cursor=',
        'status=unknown'
      ])
        expect((await app.inject({ method: 'GET', url: base + '?' + query })).statusCode).toBe(400);
      const alternate = (await store.create({ ...input, runtimeRevisionId: newEntityId() }))
        .execution;
      const selected = await read('?runtimeRevisionId=' + alternate.runtimeRevisionId);
      expect(selected.items.map((row) => row.id)).toEqual([alternate.id]);
      const claims = await store.claimPending({
        workerId: 'pages',
        staleClaimMs: 1000,
        limit: 1000
      });
      const claim = claims.find((row) => row.id === alternate.id)!;
      await store.requestCancel(tenantId, alternate.id);
      expect((await read('?status=cancelling')).items.map((row) => row.id)).toEqual([alternate.id]);
      expect(
        (await read('?status=running&runtimeRevisionId=' + alternate.runtimeRevisionId)).items
      ).toEqual([]);
      expect(
        await store.finishClaim(claim, { status: 'failed', failureCode: 'storage-fixture' })
      ).toBe(true);
      expect((await read('?status=failed')).items.map((row) => row.id)).toEqual([alternate.id]);
      expect((await read('?status=queued')).items).toEqual([]);
      allowed = false;
      expect(
        (await app.inject({ method: 'GET', url: base + '?cursor=' + first.nextCursor })).statusCode
      ).toBe(403);
      allowed = true;
      actor = { tenantId, userId: foreign.createdBy };
      expect(
        (await app.inject({ method: 'GET', url: base + '?cursor=' + first.nextCursor })).statusCode
      ).toBe(404);
      actor = null;
      expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(401);
    } finally {
      await app.close();
      if (db) await db.close();
      if (pool) {
        try {
          if (schema) await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  });
}
