import { SqlTenantStore } from '../apps/api/src/storage/tenant-store.js';
import { usageTenantSummaries } from '../apps/api/src/storage/usage-statistics-store.js';
import { MonthlyBudgetService } from '@keeco/usage';
import { SqlOpsStore } from '../apps/api/src/storage/ops-store.js';
import { postgresEngine } from '@keeco/storage';
import { registerServiceMonitorRoutes } from '../apps/api/src/ops-service-monitor.js';
import { PgDatabaseMonitor } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { registerTenantRoutes } from '../apps/api/src/tenants.js';
import { registerOpsRoutes } from '../apps/api/src/ops.js';

function pgTenantStore(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlTenantStore(
    budget.ledger,
    budget,
    usageTenantSummaries(postgresEngine(pool, { detached: true }), { runs: async () => true })
  );
}

/**
 * Tenants + ops center surfaces against real PostgreSQL: the tenant
 * lifecycle (create/list/update/suspend), governance config and quota
 * round-trips (first quota read materializes the default row), the five ops
 * read projections, and the ops action → audit-trail write/read-back loop.
 * Live-stack verification of the same contract lives in
 * 873f8bd83:scripts/acceptance/p19-live-batch9-tenants-ops.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

async function makeApp(pool: Pool): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const options = {
    pool,
    authorize: async () => true,
    authorizePlatform: async () => true,
    resolveActor: () => ({ tenantId: '', userId: 'usr-tenants-ops-test' })
  };
  registerTenantRoutes(app, { ...options, store: pgTenantStore(pool) });
  registerOpsRoutes(app, {
    ...options,
    store: new SqlOpsStore(postgresEngine(pool, { detached: true }))
  });
  registerServiceMonitorRoutes(app, { ...options, database: new PgDatabaseMonitor(pool) });
  cleanup.push(() => app.close());
  await app.ready();
  return app;
}

describePg('tenants + ops center surfaces (PostgreSQL)', () => {
  it('bounds slow monitoring separately and restores the pooled connection after success and failure', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = createPool({ ...fileConfig.database, maxConnections: 1 }, () => {});
    cleanup.push(() => pool.end());
    const client = await pool.connect();
    let failSampling = false;
    try {
      await client.query("SET statement_timeout = '100ms'");
      client.query = new Proxy(client.query, {
        apply(target, receiver, args) {
          const sql = args[0];
          if (typeof sql === 'string' && sql.includes('FROM pg_stat_database')) {
            args[0] = failSampling
              ? 'SELECT 1 / 0'
              : `WITH delayed AS MATERIALIZED (SELECT pg_sleep(0.2))
                 SELECT statistics.* FROM (${sql}) AS statistics CROSS JOIN delayed`;
          }
          return Reflect.apply(target, receiver, args);
        }
      });
    } finally {
      client.release();
    }
    const monitor = new PgDatabaseMonitor(pool);
    const sample = await monitor.sample();
    expect(sample.dbsize).toBeGreaterThan(0);
    expect(sample.conns).toBeGreaterThan(0);
    expect((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('100ms');
    failSampling = true;
    await expect(monitor.sample()).rejects.toMatchObject({ code: '22012' });
    expect((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('100ms');
    expect((await pool.query('SELECT 1 AS usable')).rows[0].usable).toBe(1);
  });

  it('serves the tenant lifecycle with governance and quota round-trips', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const app = await makeApp(pool);
    const runId = randomBytes(4).toString('hex');

    const created = await app.inject({
      method: 'POST',
      url: '/api/center/v1/tenants',
      payload: { name: `it-tenant-${runId}` }
    });
    expect(created.statusCode).toBe(201);
    const tenantId = created.json().id as string;
    expect(tenantId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    // D7: the center-surface creation path always lands organization tenants.
    expect(created.json().kind).toBe('organization');

    const listed = await app.inject({ url: '/api/center/v1/tenants' });
    expect(listed.statusCode).toBe(200);
    const listedTenant = (listed.json().data as { id: string; kind: string }[]).find(
      (tenant) => tenant.id === tenantId
    );
    expect(listedTenant?.kind).toBe('organization');

    const updated = await app.inject({
      method: 'POST',
      url: `/api/center/v1/tenants/update?id=${tenantId}`,
      payload: { name: `it-tenant-${runId}-renamed`, plan: 'enterprise' }
    });
    expect(updated.statusCode).toBe(200);
    const projected = await app.inject({ url: '/api/center/v1/tenants?page=1&search=' + tenantId });
    expect(projected.json().data[0].summary.latestActivity.action).toBe('enterprise.updated');

    expect(updated.json()).toMatchObject({
      name: `it-tenant-${runId}-renamed`,
      plan: 'enterprise'
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/center/v1/tenants/update',
          payload: { name: 'x' }
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/center/v1/tenants/update?id=tnt_absent_it',
          payload: { name: 'x' }
        })
      ).statusCode
    ).toBe(404);

    const governance = await app.inject({
      url: `/api/center/v1/tenants/governance-config?id=${tenantId}`
    });
    expect(governance.statusCode).toBe(200);
    expect(governance.json().tenantId).toBe(tenantId);
    expect(governance.json().kind).toBe('organization');
    const governanceUpdate = await app.inject({
      method: 'POST',
      url: `/api/center/v1/tenants/governance-config/update?id=${tenantId}`,
      payload: { region: 'it-region', dataRetentionDays: 90 }
    });
    expect(governanceUpdate.statusCode).toBe(200);
    expect(governanceUpdate.json()).toMatchObject({ region: 'it-region', dataRetentionDays: 90 });
    const governanceAfter = await app.inject({
      url: `/api/center/v1/tenants/governance-config?id=${tenantId}`
    });
    expect(governanceAfter.json().region).toBe('it-region');

    // First quota read materializes the default row; the update persists.
    const quota = await app.inject({ url: `/api/center/v1/tenants/quota?id=${tenantId}` });
    expect(quota.statusCode).toBe(200);
    expect(quota.json().tenantId).toBe(tenantId);
    const quotaURL = `/api/center/v1/tenants/quota/update?id=${tenantId}`;
    expect(
      (await app.inject({ method: 'POST', url: quotaURL, payload: { maxUsers: 78 } })).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: quotaURL,
          payload: { billingCycleDay: 32, reason: '账期修正', acknowledged: true }
        })
      ).statusCode
    ).toBe(400);
    await pool.query(
      'UPDATE tenant_quotas SET member_monthly_token_limit=7654321 WHERE tenant_id=$1',
      [tenantId]
    );
    const quotaUpdate = await app.inject({
      method: 'POST',
      url: `/api/center/v1/tenants/quota/update?id=${tenantId}`,
      payload: {
        maxUsers: 77,
        maxInstances: 7,
        monthlyTokenLimit: 123456789,
        reason: '扩大成员容量',
        acknowledged: true
      }
    });
    expect(quotaUpdate.statusCode).toBe(200);
    expect(quotaUpdate.json()).toMatchObject({
      maxUsers: 77,
      maxInstances: 7,
      monthlyTokenLimit: '123456789'
    });
    const quotaAfter = await app.inject({ url: `/api/center/v1/tenants/quota?id=${tenantId}` });
    expect(quotaAfter.json()).toMatchObject({ maxUsers: 77, memberMonthlyTokenLimit: '7654321' });
    const change = (
      await pool.query(
        "SELECT actor_user_id,payload FROM identity_audit_log WHERE tenant_id=$1 AND action='quota.tenant.update'",
        [tenantId]
      )
    ).rows;
    expect(change).toHaveLength(1);
    expect(change[0]).toMatchObject({
      actor_user_id: 'usr-tenants-ops-test',
      payload: {
        before: { maxUsers: 50 },
        after: { maxUsers: 77 },
        reason: '扩大成员容量',
        acknowledged: true
      }
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/center/v1/tenants/suspend',
          payload: { id: tenantId }
        })
      ).statusCode
    ).toBe(400);

    const suspended = await app.inject({
      method: 'POST',
      url: '/api/center/v1/tenants/suspend',
      payload: { id: tenantId, reason: '暂停合作', acknowledged: true }
    });
    expect(suspended.statusCode).toBe(200);
    expect(suspended.json()).toEqual({ id: tenantId, status: 'suspended' });
  });

  it('serves the ops projections and the action → audit-trail loop', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const app = await makeApp(pool);
    const runId = randomBytes(4).toString('hex');

    const instances = await app.inject({ url: '/api/center/v1/ops/instances-runtime' });
    expect(instances.statusCode).toBe(200);
    expect(Array.isArray(instances.json().runtimeTabs)).toBe(true);
    expect(Array.isArray(instances.json().instances)).toBe(true);

    const capacity = await app.inject({ url: '/api/center/v1/ops/capacity-scheduling' });
    expect(capacity.statusCode).toBe(501);

    const alerts = await app.inject({ url: '/api/center/v1/ops/observability-alerts' });
    expect(alerts.statusCode).toBe(501);

    const events = await app.inject({ url: '/api/center/v1/ops/runtime-events' });
    expect(events.statusCode).toBe(501);

    const monitor = await app.inject({ url: '/api/center/v1/ops/service-monitor' });
    expect(monitor.statusCode).toBe(200);
    expect(monitor.json().monitoring.intervalMs).toBeGreaterThan(0);
    const services = monitor.json().services as { id: string; status: string }[];
    expect(services.some((service) => service.id === 'api' && service.status === 'ok')).toBe(true);
    expect(services.some((service) => service.id === 'postgres' && service.status === 'ok')).toBe(
      true
    );

    const nodeMetrics = await app.inject({
      url: '/api/center/v1/ops/metrics-range?service=node&seconds=300'
    });
    expect(nodeMetrics.statusCode).toBe(200);
    expect(nodeMetrics.json().to - nodeMetrics.json().from).toBe(300);
    // Real host sampling: gauge series appear from the first collection round.
    expect(nodeMetrics.json().series).toBeTypeOf('object');
    expect(Object.keys(nodeMetrics.json().series as Record<string, unknown>)).toContain('mem');

    const capacityAction = await app.inject({
      method: 'POST',
      url: '/api/center/v1/ops/capacity-scheduling/actions',
      payload: { action: 'it-capacity-probe', resourceId: `it-${runId}`, reason: 'integration' }
    });
    expect(capacityAction.statusCode).toBe(200);
    expect(capacityAction.json().status).toBe('recorded');
    const eventsAction = await app.inject({
      method: 'POST',
      url: '/api/center/v1/ops/runtime-events/actions',
      payload: { action: 'it-events-probe', resourceId: `it-${runId}`, reason: 'integration' }
    });
    expect(eventsAction.statusCode).toBe(200);

    const after = await app.inject({ url: '/api/center/v1/ops/instances-runtime' });
    const audit = after.json().auditTrail as { action: string; resourceId: string }[];
    expect(
      audit.some(
        (entry) => entry.action === 'it-capacity-probe' && entry.resourceId === `it-${runId}`
      )
    ).toBe(true);
    expect(
      audit.some(
        (entry) => entry.action === 'it-events-probe' && entry.resourceId === `it-${runId}`
      )
    ).toBe(true);
  });
});
