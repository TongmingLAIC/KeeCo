import { PgDatabaseMonitor } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { registerTenantMirrorRoutes } from '../apps/api/src/tenant-mirrors.js';
import { registerResidualRoutes } from '../apps/api/src/residual.js';

/**
 * Tenant-surface mirrors (ops/observability/sandboxes) plus the center
 * observability trio against real PostgreSQL: mirror reads answer honest
 * tenant-scope pages (service-monitor probes the real database), actions
 * explicitly refuse unimplemented operations, and the sandbox pair answers the documented
 * 404/503 while no fleet adapter is composed. Live-stack verification of
 * the same contract lives in 873f8bd83:scripts/acceptance/p19-live-batch19-mirrors.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('tenant mirrors + observability surfaces (PostgreSQL)', () => {
  it('serves the ops mirrors, observability pair and sandbox boundaries', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);

    const app: FastifyInstance = Fastify({ logger: false });
    registerTenantMirrorRoutes(app, {
      database: new PgDatabaseMonitor(pool),
      resolveActor: () => ({ tenantId: 'local', userId: 'usr-mirror-test' })
    });
    registerResidualRoutes(app, {
      pool,
      resolveActor: () => ({ tenantId: 'local', userId: 'usr-mirror-test' }),
      authorize: async () => true
    });
    cleanup.push(() => app.close());
    await app.ready();

    const instances = await app.inject({ url: '/api/v1/ops/instances-runtime' });
    expect(instances.statusCode).toBe(501);
    expect(instances.json().error.code).toBe('business_operation_not_implemented');

    const capacity = await app.inject({ url: '/api/v1/ops/capacity-scheduling' });
    expect(capacity.statusCode).toBe(501);

    const alerts = await app.inject({ url: '/api/v1/ops/observability-alerts' });
    expect(alerts.statusCode).toBe(501);

    const events = await app.inject({ url: '/api/v1/ops/runtime-events' });
    expect(events.statusCode).toBe(501);

    const monitor = await app.inject({ url: '/api/v1/ops/service-monitor' });
    expect(monitor.statusCode).toBe(200);
    expect(
      (monitor.json().services as { id: string; status: string }[]).some(
        (s) => s.id === 'database' && s.status === 'healthy'
      )
    ).toBe(true);

    for (const path of [
      '/api/v1/ops/capacity-scheduling/actions',
      '/api/v1/ops/runtime-events/actions'
    ]) {
      const response = await app.inject({ method: 'POST', url: path, payload: { action: 'it' } });
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('business_operation_not_implemented');
    }

    for (const path of ['/api/v1/observability/summary', '/api/center/v1/observability/summary']) {
      const response = await app.inject({ url: path });
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('business_operation_not_implemented');
    }
    for (const path of [
      '/api/v1/observability/alerts/actions',
      '/api/v1/observability/notification-channels/upsert',
      '/api/center/v1/observability/alerts/actions',
      '/api/center/v1/observability/notification-channels/upsert'
    ]) {
      const response = await app.inject({ method: 'POST', url: path, payload: { id: 'it' } });
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('business_operation_not_implemented');
    }

    const sandboxes = await app.inject({ url: '/api/v1/sandboxes' });
    expect(sandboxes.statusCode).toBe(503);

    const detail = await app.inject({ url: '/api/v1/sandboxes/detail?id=sb_it' });
    expect(detail.statusCode).toBe(503);
    expect(detail.json().error.code).toBe('sandbox_fleet_unavailable');

    for (const path of [
      '/api/v1/sandboxes/diagnose',
      '/api/v1/sandboxes/fleet/dry-run',
      '/api/v1/sandboxes/repair/preview'
    ]) {
      const response = await app.inject({ method: 'POST', url: path, payload: { id: 'sb_it' } });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('sandbox_fleet_unavailable');
    }
  });
});
