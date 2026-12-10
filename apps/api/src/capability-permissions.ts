import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import {
  CapabilityPermissions,
  permissionActivityRoute,
  type PermissionActivityRouteContext
} from '@keeco/execution-plane';
import { mountHostRoutes } from './host-routes.js';

/** User-owned management, independent of the selected enterprise page. */
export function registerCapabilityPermissionRoutes(
  app: FastifyInstance,
  permissions: CapabilityPermissions,
  canManage: (user: { id: string; tenantId: string }, permission: string) => Promise<boolean>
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
  const managedTenant = async (request: FastifyRequest) => {
    const target = (request.query as { tenantId?: string }).tenantId;
    const context = (await permissions.identity(source(request))).contexts.find(
      (c) => c.tenantId === target && c.kind !== 'personal'
    );
    const user = context ? { id: context.id, tenantId: context.tenantId } : undefined;
    if (!user || !(await canManage(user, 'capability.policy.manage')))
      throw Object.assign(new Error('forbidden'), { statusCode: 403 });
    return user;
  };
  app.get('/api/v1/capability-permission-policies', async (request) => {
    const user = await managedTenant(request);
    return {
      tenantId: user.tenantId,
      capabilities: permissions
        .definitionsFor([{ id: user.id, tenantId: user.tenantId }])
        .filter((d) => !d.tenantId || d.tenantId === user.tenantId)
        // These rows edit the enterprise's policy, including its policy for built-in tools.
        .map((d) => ({ ...d, enterpriseProvided: true })),
      policies: (
        await permissions.pool.query(
          'SELECT capability,allow_use AS "allowUse",allow_delegation AS "allowDelegation",allow_persistent AS "allowPersistent",require_confirmation AS "requireConfirmation",revision FROM capability_enterprise_policies WHERE tenant_id=$1',
          [user.tenantId]
        )
      ).rows
    };
  });
  app.post('/api/v1/capability-permission-policies', async (request, reply) => {
    const user = await managedTenant(request);
    const input = z
      .strictObject({
        tenantId: z.string().min(1),
        capability: z.string(),
        allowUse: z.boolean(),
        allowDelegation: z.boolean(),
        allowPersistent: z.boolean(),
        requireConfirmation: z.boolean().optional(),
        revision: z.number().int().nonnegative()
      })
      .safeParse(request.body);
    if (!input.success || !permissions.definition(input.data.capability))
      return reply.code(400).send({ error: { code: 'invalid_policy' } });
    const p = input.data;
    if (p.tenantId !== user.tenantId)
      return reply.code(409).send({ error: { code: 'policy_target_changed' } });
    try {
      const result = await permissions.setEnterprisePolicy(source(request), p);
      return { revision: result.revision };
    } catch (error) {
      if (
        error instanceof Error &&
        'statusCode' in error &&
        [400, 403, 409].includes(Number(error.statusCode))
      )
        return reply.code(Number(error.statusCode)).send({ error: { code: error.message } });
      throw error;
    }
  });
}
