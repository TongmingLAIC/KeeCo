import { SqlTenantStore } from '../apps/api/src/storage/tenant-store.js';
import { usageTenantSummaries } from '../apps/api/src/storage/usage-statistics-store.js';
import { postgresEngine, sqliteEngine } from '@keeco/storage';
import { MonthlyBudgetService } from '@keeco/usage';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteTenantStore } from '../apps/api/src/storage/tenant-store.js';
import type { TenantStore } from '../apps/api/src/storage/tenant-store.js';
import type { Pool } from 'pg';
import { registerTenantRoutes } from '../apps/api/src/tenants.js';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

function pgTenantStore(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlTenantStore(
    budget.ledger,
    budget,
    usageTenantSummaries(postgresEngine(pool, { detached: true }), { runs: async () => true })
  );
}

const pgConfig = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
for (const engine of ['sqlite', 'postgresql'] as const) {
  describe.skipIf(engine === 'postgresql' && !existsSync(pgConfig))(
    `shared tenant HTTP contract (${engine})`,
    () => {
      it('persists lifecycle changes and audits while preserving personal ownership', async () => {
        const cleanup: Array<() => Promise<unknown>> = [];
        const root = await mkdtemp(join(tmpdir(), 'keeco-tenant-contract-'));
        cleanup.push(() => rm(root, { recursive: true, force: true }));
        try {
          let store: TenantStore;
          let auditCount: () => Promise<number>;
          let personalId: string;
          const actorUserId = newEntityId();
          if (engine === 'sqlite') {
            const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
            cleanup.push(() => db.close());
            const owner = await ensureTestLocalOwner(db);
            personalId = owner.tenantId;
            store = await openSqliteTenantStore(
              db,
              usageTenantSummaries(sqliteEngine(db), {
                runs: async () =>
                  !!(
                    await db.query(
                      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs'"
                    )
                  ).rows.length
              })
            );
            auditCount = async () =>
              Number(
                (
                  await db.query(
                    "SELECT count(*) AS n FROM identity_audit_log WHERE action LIKE 'enterprise.%'"
                  )
                ).rows[0]!.n
              );
          } else {
            const config = await loadConfig(pgConfig);
            if (!config.database) throw new Error('Isolated PostgreSQL config required');
            const pool = await openMigratedTestPool(config.database, cleanup);
            personalId = newEntityId();
            await pool.query(
              "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Personal','personal')",
              [personalId]
            );
            store = pgTenantStore(pool);
            auditCount = async () =>
              Number(
                (
                  await pool.query(
                    "SELECT count(*) AS n FROM identity_audit_log WHERE action LIKE 'enterprise.%'"
                  )
                ).rows[0]!.n
              );
          }
          const app = Fastify();
          cleanup.push(() => app.close());
          let platform = true;
          registerTenantRoutes(app, {
            store,
            authorize: async () => true,
            authorizePlatform: async () => platform,
            resolveActor: () => ({ tenantId: '', userId: actorUserId })
          });
          const before = await store.get(personalId);
          expect((await app.inject('/api/center/v1/tenants')).json().data).toEqual([]);
          const create = await app.inject({
            method: 'POST',
            url: '/api/center/v1/tenants',
            payload: { name: 'Test Workspace' }
          });
          expect(create.statusCode, create.body).toBe(201);
          const id = create.json().id;
          expect(id).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          );
          const update = await app.inject({
            method: 'POST',
            url: '/api/center/v1/tenants/governance-config/update?id=' + id,
            payload: {
              region: 'test-region',
              ssoRequired: true,
              managerEmails: ['operator@example.test']
            }
          });
          expect(update.statusCode, update.body).toBe(200);
          expect(update.json()).toMatchObject({
            tenantId: id,
            region: 'test-region',
            ssoRequired: true,
            managerEmails: ['operator@example.test']
          });
          const list = await app.inject(
            '/api/center/v1/tenants?search=workspace&page=99&pageSize=1&sort=name&order=asc'
          );
          expect(list.json().pagination).toEqual({ current: 1, pageSize: 1, total: 1 });
          expect(list.json().data[0]).toMatchObject({ id, memberCount: 0 });
          const freeze = {
            method: 'POST' as const,
            url: '/api/center/v1/tenants/suspend',
            payload: { id, reason: 'Contract test', acknowledged: true }
          };
          expect((await app.inject(freeze)).statusCode).toBe(200);
          expect((await app.inject(freeze)).statusCode).toBe(404);
          expect(await auditCount()).toBe(3);
          platform = false;
          expect(
            (
              await app.inject({
                method: 'POST',
                url: '/api/center/v1/tenants/update?id=' + id,
                payload: { name: 'Denied' }
              })
            ).statusCode
          ).toBe(403);
          expect((await store.get(id))!.name).toBe('Test Workspace');
          expect(await store.get(personalId)).toEqual(before);
        } finally {
          for (const close of cleanup.reverse()) await close();
        }
      }, 120_000);
    }
  );
}
