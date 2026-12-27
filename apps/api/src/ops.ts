import { newEntityId } from '@keeco/ids';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OpsStoreUnavailable, type OpsStore } from './storage/ops-store.js';

/** Legacy operations projections. Only persisted ledger/audit facts are returned.
 * Recording an action does not dispatch it or prove execution. */

export interface OpsRouteOptions {
  store: OpsStore;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

function pageBase(scope: string, generatedAt: string): Record<string, unknown> {
  return { scope, generatedAt, metrics: [] };
}

function withStoreErrors(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      if (!(error instanceof OpsStoreUnavailable)) throw error;
      return reply.code(503).send({
        error: {
          code: 'ops_store_unavailable',
          message: 'Operations data is temporarily unavailable.'
        }
      });
    }
  };
}

export function registerOpsRoutes(app: FastifyInstance, options: OpsRouteOptions): void {
  const { store, authorize, resolveActor } = options;

  const requirePermission = async (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    if (!(await authorize(actor, permission))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  // ---- instances runtime: projection from the run ledger ----
  app.get(
    '/api/center/v1/ops/instances-runtime',
    withStoreErrors(async (request, reply) => {
      const actor = await requirePermission(request, 'workspace.access', reply);
      if (!actor) return reply;
      const runs = await store.runs();
      const page = {
        ...pageBase('platform', new Date().toISOString()),
        runtimeTabs: [{ key: 'runs', label: 'Runs', count: runs.length }],
        instances: runs.map((row) => ({
          id: row['id'],
          status: row['status'],
          startedAt: new Date(String(row['created_at'])).toISOString(),
          updatedAt: new Date(String(row['updated_at'])).toISOString()
        })),
        events: [],
        auditTrail: await store.auditTrail()
      };
      return reply.send(page);
    })
  );

  // These legacy capabilities have no assembled data provider or executor.
  // Do not represent absence of an implementation as a healthy empty system.
  const unavailable = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    return reply.code(501).send({
      error: {
        code: 'capability_unavailable',
        message: 'This operations capability is not available.'
      }
    });
  };
  app.get('/api/center/v1/ops/capacity-scheduling', unavailable);
  app.get('/api/center/v1/ops/observability-alerts', unavailable);
  app.get('/api/center/v1/ops/runtime-events', unavailable);

  // ---- action recording (capacity + runtime events) ----
  const recordAction = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as {
      action?: string;
      resourceId?: string;
      reason?: string;
      acknowledged?: boolean;
    };
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (
      action === '' ||
      action.length > 256 ||
      (body.resourceId !== undefined &&
        (typeof body.resourceId !== 'string' || body.resourceId.length > 256)) ||
      (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 4096))
    ) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: '请提供有效的操作、资源标识和原因。'
        }
      });
    }
    const id = newEntityId();
    const resourceId = String(body['resourceId'] ?? '').trim();
    await store.recordAction({
      id,
      action,
      resourceId,
      actorId: actor.userId,
      note: String(body['reason'] ?? '')
    });
    return reply.send({
      status: 'recorded',
      action,
      ...(resourceId !== '' ? { resourceId } : {}),
      audit: id,
      warnings: ['Action recorded only; no operation was dispatched.']
    });
  };

  app.post('/api/center/v1/ops/capacity-scheduling/actions', withStoreErrors(recordAction));
  app.post('/api/center/v1/ops/runtime-events/actions', withStoreErrors(recordAction));
}
