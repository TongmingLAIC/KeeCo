import type { FastifyInstance } from 'fastify';

/** Legacy tenant routes. Missing providers are unavailable, not empty state. */

import type { DatabaseMonitor } from '@keeco/storage';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface MirrorRouteOptions {
  database: DatabaseMonitor;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

export function registerTenantMirrorRoutes(
  app: FastifyInstance,
  options: MirrorRouteOptions
): void {
  const { database, resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const unavailable = (reply: FastifyReply) =>
    reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });

  // ---- ops mirrors ----
  app.get('/api/v1/ops/instances-runtime', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.get('/api/v1/ops/capacity-scheduling', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/v1/ops/capacity-scheduling/actions', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });
  app.get('/api/v1/ops/observability-alerts', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.get('/api/v1/ops/runtime-events', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/v1/ops/runtime-events/actions', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });
  app.get('/api/v1/ops/service-monitor', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    const dbOk = await database.reachable();
    return reply.code(dbOk ? 200 : 503).send({
      scope: 'tenant',
      generatedAt: new Date().toISOString(),
      metrics: [],
      services: [
        { id: 'api', status: 'healthy' },
        { id: 'database', status: dbOk ? 'healthy' : 'degraded' }
      ]
    });
  });

  // ---- sandbox mirrors ----
  const fleetUnavailable = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await requireActor(request, reply))) return reply;
    return reply.code(503).send({
      error: { code: 'sandbox_fleet_unavailable', message: 'No fleet adapter composed.' }
    });
  };
  app.get('/api/v1/sandboxes', fleetUnavailable);
  app.get('/api/v1/sandboxes/detail', fleetUnavailable);
  app.post('/api/v1/sandboxes/diagnose', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: { code: 'sandbox_fleet_unavailable', message: 'No fleet adapter composed.' }
    });
  });
  app.post('/api/v1/sandboxes/fleet/dry-run', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: { code: 'sandbox_fleet_unavailable', message: 'No fleet adapter composed.' }
    });
  });
  app.post('/api/v1/sandboxes/repair/preview', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: { code: 'sandbox_fleet_unavailable', message: 'No fleet adapter composed.' }
    });
  });

  // ---- observability mirrors ----
  app.get('/api/v1/observability/summary', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/v1/observability/alerts/actions', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });
  app.post('/api/v1/observability/notification-channels/upsert', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });

  // (enterprise-auth test/sync-dry-run/rotate-certificate are registered by
  // enterprise-auth.ts — duplicating them here made Fastify abort boot with
  // "Method 'POST' already declared".)
}
