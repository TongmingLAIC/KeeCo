import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CapabilityPermissions,
  permissionScopeSchema,
  SYSTEM_PERMISSION_KEY
} from '@keeco/execution-plane';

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
  app.get('/api/v1/account/capability-authorizations', async (request) => {
    const actor = source(request);
    const query = z
      .object({
        executorKey: z.string().min(1).max(500).default('builtin:assistant'),
        scope: z.literal('system').optional()
      })
      .parse(request.query);
    const snapshot = await permissions.snapshot(
      actor,
      query.scope === 'system' ? SYSTEM_PERMISSION_KEY : query.executorKey
    );
    // Application settings are managed by their authoritative application detail.
    // Historical execution/grant records remain available in this directory.
    return {
      ...snapshot,
      capabilities: snapshot.capabilities.filter(
        (item) => !permissions.applicationPolicyKey(item.id)
      )
    };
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
  app.post('/api/v1/account/capability-settings/mode', async (request, reply) => {
    const input = z
      .strictObject({
        executorKey: z.string().min(1).max(500).default('builtin:assistant'),
        scope: z.literal('system').optional(),
        capability: z.string().min(1),
        revision: z.number().int().nonnegative(),
        definitionDigest: z.string().regex(/^[a-f0-9]{64}$/),
        mode: z.enum(['unset', 'allow', 'deny'])
      })
      .safeParse(request.body);
    if (!input.success)
      return reply.code(400).send({ error: { code: 'invalid_capability_setting' } });
    if (permissions.usesProviderAvailability(input.data.capability)) {
      source(request);
      return reply.code(410).send({ error: { code: 'use_installation_switch' } });
    }
    try {
      return await permissions.setMode(
        source(request),
        input.data,
        input.data.mode,
        input.data.scope === 'system' ? SYSTEM_PERMISSION_KEY : input.data.executorKey
      );
    } catch {
      return reply.code(409).send({ error: { code: 'capability_setting_conflict' } });
    }
  });
  app.post('/api/v1/account/capability-settings', async (request, reply) => {
    const input = z
      .strictObject({
        executorKey: z.string().min(1).max(500).default('builtin:assistant'),
        scope: z.literal('system').optional(),
        capability: z.string().min(1),
        enabled: z.boolean(),
        revision: z.number().int().nonnegative()
      })
      .safeParse(request.body);
    if (!input.success)
      return reply.code(400).send({ error: { code: 'invalid_capability_setting' } });
    if (permissions.usesProviderAvailability(input.data.capability)) {
      source(request);
      return reply.code(410).send({ error: { code: 'use_installation_switch' } });
    }
    try {
      return await permissions.setEnabled(
        source(request),
        input.data.capability,
        input.data.enabled,
        input.data.revision,
        input.data.scope === 'system' ? SYSTEM_PERMISSION_KEY : input.data.executorKey
      );
    } catch {
      return reply.code(409).send({ error: { code: 'capability_setting_conflict' } });
    }
  });
  app.post('/api/v1/account/capability-settings/batch', async (request, reply) => {
    const input = z
      .strictObject({
        executorKey: z.string().min(1).max(500).default('builtin:assistant'),
        scope: z.literal('system').optional(),
        enabled: z.boolean(),
        items: z
          .array(
            z.strictObject({
              capability: z.string().min(1),
              revision: z.number().int().nonnegative(),
              definitionDigest: z.string().regex(/^[a-f0-9]{64}$/)
            })
          )
          .min(1)
          .max(500)
          .refine((items) => new Set(items.map((i) => i.capability)).size === items.length)
      })
      .safeParse(request.body);
    if (!input.success)
      return reply.code(400).send({ error: { code: 'invalid_capability_batch' } });
    if (input.data.items.some((item) => permissions.usesProviderAvailability(item.capability))) {
      source(request);
      return reply.code(410).send({ error: { code: 'use_installation_switch' } });
    }
    try {
      return await permissions.setEnabledBatch(
        source(request),
        input.data.items,
        input.data.enabled,
        input.data.scope === 'system' ? SYSTEM_PERMISSION_KEY : input.data.executorKey
      );
    } catch {
      return reply.code(409).send({
        error: {
          code: 'capability_batch_conflict',
          message: '有操作的授权状态或使用条件已变化，本次修改未保存。请刷新后重新确认。'
        }
      });
    }
  });
  const grantSchema = z.strictObject({
    executorKey: z.string().min(1).max(500).default('builtin:assistant'),
    capability: z.string(),
    scope: permissionScopeSchema
  });
  app.post('/api/v1/account/capability-authorizations', async (request, reply) => {
    const input = grantSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: { code: 'invalid_authorization' } });
    const actor = source(request),
      definition = permissions.definition(input.data.capability);
    if (permissions.usesProviderAvailability(input.data.capability))
      return reply.code(410).send({ error: { code: 'use_installation_switch' } });
    // Exact call scopes can only originate from a trusted pending call.
    if (!definition?.delegated || input.data.scope.kind !== 'resources')
      return reply.code(400).send({ error: { code: 'pending_call_required' } });
    const executors = await permissions.executors(actor);
    if (!executors.some((e) => e.key === input.data.executorKey))
      return reply.code(403).send({ error: { code: 'executor_authorization_required' } });
    try {
      return await permissions.save(actor, {
        ...input.data,
        title: definition.title,
        scopeLabel: '',
        canRemember: true
      });
    } catch {
      return reply.code(409).send({
        error: {
          code: 'authorization_scope_changed',
          message: '授权范围或企业策略已变化，请刷新后重试。'
        }
      });
    }
  });
  app.post('/api/v1/account/capability-authorizations/:id/revoke', async (request, reply) => {
    const input = z.strictObject({ revision: z.number().int().positive() }).safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: { code: 'invalid_revision' } });
    try {
      await permissions.revoke(
        source(request),
        (request.params as { id: string }).id,
        input.data.revision
      );
      return { ok: true };
    } catch {
      return reply.code(409).send({ error: { code: 'authorization_conflict' } });
    }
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
