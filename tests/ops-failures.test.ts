import { SqlOpsStore } from '../apps/api/src/storage/ops-store.js';
import { postgresEngine } from '@keeco/storage';
import { registerServiceMonitorRoutes } from '../apps/api/src/ops-service-monitor.js';
import { PgDatabaseMonitor } from '@keeco/storage';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool, QueryConfig } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerOpsRoutes } from '../apps/api/src/ops.js';
import { queryText } from './helpers/bounded-test-database.js';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
const prefix = '/api/center/v1/ops';
function setup(query: ReturnType<typeof vi.fn>, authorized = true, authenticated = true) {
  const app = Fastify();
  apps.push(app);
  registerOpsRoutes(app, {
    store: new SqlOpsStore(postgresEngine({ query } as unknown as Pool, { detached: true })),
    authorize: async () => authorized,
    resolveActor: () => (authenticated ? { tenantId: '', userId: 'test-operator' } : null)
  });
  registerServiceMonitorRoutes(app, {
    database: new PgDatabaseMonitor({ query } as unknown as Pool),
    authorize: async () => authorized,
    resolveActor: () => (authenticated ? { tenantId: '', userId: 'test-operator' } : null)
  });
  return app;
}

describe('operations failure and receipt boundaries', () => {
  it.each(['runs', 'audit'])(
    'does not disguise %s read failures as empty state',
    async (failure) => {
      const query = vi.fn(async (sql: string | QueryConfig) => {
        if (failure === 'runs' || queryText(sql).includes('ops_audit_trail'))
          throw new Error('private database detail');
        return { rows: [] };
      });
      const response = await setup(query).inject(`${prefix}/instances-runtime`);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: { code: 'ops_store_unavailable', message: expect.any(String) }
      });
      expect(response.body).not.toContain('private database detail');
    }
  );
  it.each(['capacity-scheduling', 'runtime-events'])(
    'never returns an audit receipt for failed %s writes',
    async (capability) => {
      const query = vi.fn().mockRejectedValue(new Error('private SQL'));
      const response = await setup(query).inject({
        method: 'POST',
        url: `${prefix}/${capability}/actions`,
        payload: { action: 'inspect' }
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).not.toHaveProperty('audit');
    }
  );
  it('rejects a write that produced no durable receipt', async () => {
    const response = await setup(vi.fn().mockResolvedValue({ rows: [] })).inject({
      method: 'POST',
      url: `${prefix}/runtime-events/actions`,
      payload: { action: 'inspect' }
    });
    expect(response.statusCode).toBe(503);
  });
  it('distinguishes recording an action from dispatching it', async () => {
    const query = vi.fn(async (_sql: string, values: unknown[]) => ({ rows: [{ id: values[0] }] }));
    const response = await setup(query).inject({
      method: 'POST',
      url: `${prefix}/runtime-events/actions`,
      payload: { action: 'inspect', resourceId: 'resource' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'recorded',
      audit: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
      warnings: [expect.stringContaining('no operation was dispatched')]
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('reports actual empty ledger without inventing workers', async () => {
    const response = await setup(vi.fn().mockResolvedValue({ rows: [] })).inject(
      `${prefix}/instances-runtime`
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      instances: [],
      auditTrail: [],
      runtimeTabs: [{ key: 'runs', count: 0 }]
    });
    expect(response.json().runtimeTabs).toHaveLength(1);
  });
  it.each(['capacity-scheduling', 'observability-alerts', 'runtime-events'])(
    'marks unassembled %s as unavailable',
    async (capability) => {
      const query = vi.fn();
      const response = await setup(query).inject(`${prefix}/${capability}`);
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('capability_unavailable');
      expect(query).not.toHaveBeenCalled();
    }
  );
  it('marks database health failure as unavailable', async () => {
    const response = await setup(vi.fn().mockRejectedValue(new Error('database failure'))).inject(
      `${prefix}/service-monitor`
    );
    expect(response.statusCode).toBe(503);
    expect(response.json().services).toContainEqual(
      expect.objectContaining({ id: 'postgres', status: 'error' })
    );
  });
  it.each([
    'service=',
    'service=node&from=200&to=100',
    'service=node&seconds=999999',
    'service=' + 'x'.repeat(200)
  ])('rejects malformed metrics range %s', async (search) => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const response = await setup(query).inject(`${prefix}/metrics-range?${search}`);
    expect(response.statusCode).toBe(400);
  });
  it('serves metrics ranges only with the platform permission', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const denied = setup(query, false);
    expect(
      (await denied.inject(`${prefix}/metrics-range?service=node&seconds=300`)).statusCode
    ).toBe(403);
    const anonymous = setup(query, true, false);
    expect(
      (await anonymous.inject(`${prefix}/metrics-range?service=node&seconds=300`)).statusCode
    ).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });
  it.each([
    { authorized: false, authenticated: true, status: 403 },
    { authorized: false, authenticated: false, status: 401 }
  ])(
    'denies access before reading or writing: $status',
    async ({ authorized, authenticated, status }) => {
      const query = vi.fn();
      const app = setup(query, authorized, authenticated);
      expect((await app.inject(`${prefix}/instances-runtime`)).statusCode).toBe(status);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${prefix}/runtime-events/actions`,
            payload: { action: 'inspect' }
          })
        ).statusCode
      ).toBe(status);
      expect(query).not.toHaveBeenCalled();
    }
  );
  it.each([{}, { action: false }, { action: 'inspect', reason: {} }])(
    'rejects malformed actions without a write',
    async (payload) => {
      const query = vi.fn();
      expect(
        (
          await setup(query).inject({
            method: 'POST',
            url: `${prefix}/runtime-events/actions`,
            payload
          })
        ).statusCode
      ).toBe(400);
      expect(query).not.toHaveBeenCalled();
    }
  );
});
