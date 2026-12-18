import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import {
  CapabilityPermissions,
  permissionActivityRoute,
  type PermissionActivityRouteContext
} from '@keeco/execution-plane';
import { registerEnterpriseResourceGrantRoutes } from './enterprise-resource-grants.js';
import type { RequestableResources } from './enterprise-resource-requests.js';
import { mountHostRoutes } from './host-routes.js';

/** User-owned management, independent of the selected enterprise page. */
export function registerCapabilityPermissionRoutes(
  app: FastifyInstance,
  permissions: CapabilityPermissions,
  canManage: (user: { id: string; tenantId: string }, permission: string) => Promise<boolean>,
  requestable?: RequestableResources
) {
  const source = (request: FastifyRequest) => {
    const principal = request.sessionPrincipal;
    const value =
      request.localActor?.userId ??
      request.accountPrincipal?.authentication ??
      principal?.accountAuthentication ??
      principal?.authenticatedUserId ??
      principal?.user.id;
    if (!value) throw Object.assign(new Error('authentication_required'), { statusCode: 401 });
    return value;
  };
  app.get('/api/v1/account/permission-decisions', async (request) => {
    const { before, sessionId } = z
      .strictObject({ before: z.uuidv7().optional(), sessionId: z.uuidv7().optional() })
      .parse(request.query);
    return permissions.decisionHistory(source(request), before, sessionId);
  });
  mountHostRoutes(app, [permissionActivityRoute], {
    context: (request): PermissionActivityRouteContext => ({
      permissions,
      actor: () => source(request)
    }),
    invalid: () => new RouteError(400, 'invalid_permission_activity_request', '权限记录查询无效。'),
    failure(error) {
      throw error;
    }
  });
  app.post('/api/v1/account/task-delegations/:id/revoke', async (request, reply) => {
    const input = z
      .strictObject({ sourceCallId: z.string().min(1).max(512) })
      .safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: { code: 'invalid_task_delegation' } });
    try {
      await permissions.revokeTaskDelegation(
        source(request),
        (request.params as { id: string }).id,
        input.data.sourceCallId
      );
      return { ok: true };
    } catch {
      return reply.code(409).send({ error: { code: 'task_authorization_conflict' } });
    }
  });
  app.post('/api/v1/account/office-task-authorizations/:id/revoke', async (request, reply) => {
    try {
      await permissions.revokeOfficeTask(source(request), (request.params as { id: string }).id);
      return { ok: true };
    } catch {
      return reply.code(409).send({ error: { code: 'task_authorization_conflict' } });
    }
  });
  for (const path of [
    '/api/v1/account/capability-settings',
    '/api/v1/account/capability-settings/mode',
    '/api/v1/account/capability-settings/batch',
    '/api/v1/account/capability-authorizations',
    '/api/v1/account/capability-authorizations/:id/revoke'
  ]) {
    app.post(path, async (request, reply) => {
      source(request);
      return reply.code(410).send({ error: { code: 'capability_settings_retired' } });
    });
  }
  app.get('/api/v1/account/capability-authorizations', async (request, reply) => {
    source(request);
    return reply.code(410).send({ error: { code: 'capability_settings_retired' } });
  });
  registerEnterpriseResourceGrantRoutes(app, permissions, canManage, requestable);
}
