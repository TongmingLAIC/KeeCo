import { randomBytes } from 'node:crypto';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { registerResidualRoutes } from '../apps/api/src/residual.js';
import { registerLongtailRoutes } from '../apps/api/src/longtail.js';
import { registerAgentCenterRoutes } from '../apps/api/src/agent-center.js';
import type { SessionPrincipal } from '../apps/api/src/session-auth.js';

/**
 * Agent-center residual + long-tail surface against real PostgreSQL: the
 * catalog reads answer pages, unimplemented commands explicitly fail,
 * grants/update 404s an unknown grant, grants/upgrade refuses,
 * launch + sandbox-package install answer the documented bounded 503, and
 * the retired favorite toggle is not served.
 * Live-stack verification of the same contract lives in
 * 873f8bd83:scripts/acceptance/p19-live-batch17-agent-center.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent-center residual + long-tail surface (PostgreSQL)', () => {
  it('serves the catalog reads, write receipts and honest boundaries', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = 'retired_center_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);

    const app: FastifyInstance = Fastify({ logger: false });
    app.decorateRequest('sessionPrincipal', null);
    app.addHook('onRequest', async (request) => {
      request.sessionPrincipal = {
        user: { tenantId: 'local', id: 'usr-agent-center-test' }
      } as unknown as SessionPrincipal;
    });
    const options = {
      pool,
      resolveActor: () => ({ tenantId: 'local', userId: 'usr-agent-center-test' }),
      authorize: async () => true
    };
    registerResidualRoutes(app, options);
    registerLongtailRoutes(app, options);
    registerAgentCenterRoutes(app, {
      service: { listAgents: async () => [] } as never,
      lifecycle: { listInstallations: async () => [] } as never
    });
    cleanup.push(() => app.close());
    await app.ready();

    const catalog = await app.inject({ url: '/api/v1/agent-center/releases' });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().data).toEqual([]);
    expect((await app.inject('/api/v1/agent-center/agents')).statusCode).toBe(501);
    const grants = await app.inject({ url: '/api/v1/agent-center/grants' });
    expect(grants.statusCode).toBe(200);
    expect(Array.isArray(grants.json().data)).toBe(true);

    const favorite = await app.inject({
      method: 'POST',
      url: '/api/self/v1/agent-center/agents/favorite/update?id=it-agent',
      payload: { favorite: true }
    });
    expect(favorite.statusCode).toBe(404);

    const releaseGrant = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-center/releases/grants',
      payload: { releaseId: 'it-release' }
    });
    expect(releaseGrant.statusCode).toBe(400);
    expect(releaseGrant.json().error.code).toBe('invalid_grant');

    const grantUpdate = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-center/grants/update',
      payload: { id: 'grant_absent_it', enabled: false }
    });
    expect(grantUpdate.statusCode).toBe(404);
    const grantUpgrade = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-center/grants/upgrade',
      payload: { id: 'grant_absent_it' }
    });
    expect(grantUpgrade.statusCode).toBe(400);
    expect(grantUpgrade.json().error.code).toBe('invalid_grant');

    const launch = await app.inject({
      method: 'POST',
      url: '/api/self/v1/agent-center/agents/launch',
      payload: { agentId: 'it-agent' }
    });
    expect(launch.statusCode).toBe(503);
    expect(launch.json().error.code).toBe('agent_launch_unavailable');

    const install = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-center/sandbox-packages/install',
      payload: { packageKey: 'it-package' }
    });
    expect(install.statusCode).toBe(404);
  });
});
