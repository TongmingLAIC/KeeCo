import { PgDatabaseMonitor } from '@keeco/storage';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { registerTenantMirrorRoutes } from '../apps/api/src/tenant-mirrors.js';
import { registerResidualRoutes } from '../apps/api/src/residual.js';

const paths = [
  '/api/v1/ops/instances-runtime',
  '/api/v1/ops/capacity-scheduling',
  '/api/v1/ops/observability-alerts',
  '/api/v1/ops/runtime-events',
  '/api/v1/observability/summary',
  '/api/self/v1/matter-impact',
  '/api/self/v1/matter-message-assignments',
  '/api/self/v1/models/revisions',
  '/api/v1/agent-center/agents',
  '/api/v1/settings/default-initial-password',
  '/api/v1/settings/email-domains',
  '/api/v1/workflow-materials/security',
  '/api/center/v1/integrations/feishu/events',
  '/api/center/v1/observability/summary'
];
it.each(paths)(
  'distinguishes unavailable %s from a successfully queried empty dataset',
  async (url) => {
    const query = vi.fn();
    let authenticated = true;
    const options = {
      pool: { query } as unknown as Pool,
      authorize: async () => true,
      resolveActor: () => (authenticated ? { tenantId: 'isolated', userId: 'owner' } : null)
    };
    const app = Fastify();
    try {
      registerTenantMirrorRoutes(app, {
        ...options,
        database: new PgDatabaseMonitor(options.pool)
      });
      registerResidualRoutes(app, options);
      const response = await app.inject(url);
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('business_operation_not_implemented');
      authenticated = false;
      expect((await app.inject(url)).statusCode).toBe(401);
      expect(query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }
);
