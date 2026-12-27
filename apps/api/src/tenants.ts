import { MonthlyBudgetError } from '@keeco/usage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TenantStore, TenantRow } from './storage/tenant-store.js';
import { newEntityId } from '@keeco/ids';

/**
 * Tenant management — the center surface for tenant lifecycle (create,
 * update, suspend) with governance configuration (plan, region, language,
 * retention, model group, SSO policy) and per-tenant quotas. Reads gate
 * workspace.access; writes gate tenant.manage (the directory-admin
 * permission family that system_admin and tenant_admin hold).
 */

export interface TenantRouteOptions {
  store: TenantStore;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  authorizePlatform?: (
    actor: { tenantId: string; userId: string },
    permission: string
  ) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

function tenantWire(row: TenantRow): Record<string, unknown> {
  return {
    id: row['id'],
    name: row['name'],
    status: row['status'],
    kind: row['kind'],
    ...(row['member_count'] != null ? { memberCount: Number(row['member_count']) } : {}),
    ...(String(row['tenant_identifier'] ?? '') !== ''
      ? { tenantIdentifier: row['tenant_identifier'] }
      : {}),
    ...(String(row['enterprise_domain'] ?? '') !== ''
      ? { enterpriseDomain: row['enterprise_domain'] }
      : {}),
    managerEmails: row['manager_emails'],
    plan: row['plan'],
    region: row['region'],
    defaultLanguage: row['default_language'],
    dataRetentionDays: Number(row['data_retention_days']),
    modelGroup: row['model_group'],
    agentVisibility: row['agent_visibility'],
    connectorScope: row['connector_scope'],
    ssoRequired: row['sso_required'],
    apiKeyPolicy: row['api_key_policy'],
    auditRetentionDays: Number(row['audit_retention_days']),
    sensitiveConfigLock: row['sensitive_config_lock'],
    workspaceLimit: Number(row['workspace_limit']),
    createdAt: new Date(String(row['created_at'])).toISOString(),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

function quotaWire(row: TenantRow): Record<string, unknown> {
  return {
    // tenant_quotas is keyed by tenant_id; it has no separate entity ID.
    id: row['tenant_id'],
    tenantId: row['tenant_id'],
    maxUsers: Number(row['max_users']),
    maxInstances: Number(row['max_instances']),
    maxRunningInstances: Number(row['max_running_instances']),
    billingCycleDay: Number(row['billing_cycle_day']),
    monthlyTokenLimit: String(row['monthly_token_limit']),
    monthlyCostLimitCents: String(row['monthly_cost_limit_cents']),
    memberMonthlyTokenLimit: String(row['member_monthly_token_limit']),
    memberMonthlyCostLimitCents: String(row['member_monthly_cost_limit_cents']),
    createdAt: new Date(String(row['created_at'])).toISOString(),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

function governanceWire(row: TenantRow): Record<string, unknown> {
  return {
    tenantId: row['id'],
    kind: row['kind'],
    tenantIdentifier: String(row['tenant_identifier'] ?? ''),
    enterpriseDomain: String(row['enterprise_domain'] ?? ''),
    managerEmails: row['manager_emails'],
    plan: row['plan'],
    region: row['region'],
    defaultLanguage: row['default_language'],
    dataRetentionDays: Number(row['data_retention_days']),
    workspaceLimit: Number(row['workspace_limit']),
    modelGroup: row['model_group'],
    agentVisibility: row['agent_visibility'],
    connectorScope: row['connector_scope'],
    ssoRequired: row['sso_required'],
    apiKeyPolicy: row['api_key_policy'],
    auditRetentionDays: Number(row['audit_retention_days']),
    sensitiveConfigLock: row['sensitive_config_lock'],
    createdAt: new Date(String(row['created_at'])).toISOString(),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

export function registerTenantRoutes(app: FastifyInstance, options: TenantRouteOptions): void {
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
    const platform = request.url.split('?')[0]!.startsWith('/api/center/v1/tenants');
    const allowed = platform
      ? actor.tenantId === '' && (await options.authorizePlatform?.(actor, 'tenant.manage'))
      : await authorize(actor, permission);
    if (!allowed) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  // Enterprise metadata is scoped by the verified management principal, never
  // by a tenant ID supplied in the body or URL. Existing grants stay unchanged.
  app.get('/api/v1/org/profile', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const row = await store.profile(actor.tenantId);
    return row ? reply.send(row) : reply.code(404).send({ error: 'enterprise_unavailable' });
  });
  app.post('/api/v1/org/profile', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    let sameOrigin = false;
    try {
      sameOrigin =
        typeof request.headers.origin === 'string' &&
        new URL(request.headers.origin).origin ===
          new URL(`${request.protocol}://${request.host}`).origin;
    } catch {
      /* Invalid origins are refused. */
    }
    if (!sameOrigin) return reply.code(403).send({ error: 'same_origin_required' });
    const body = request.body as Record<string, unknown> | null;
    if (
      !body ||
      typeof body.name !== 'string' ||
      Object.keys(body).some((key) => key !== 'name') ||
      !body.name.trim() ||
      body.name.trim().length > 120
    )
      return reply.code(400).send({ error: 'invalid_enterprise_name' });
    const updated = await store.updateProfile(actor, body.name.trim());
    return updated
      ? reply.send(updated)
      : reply.code(404).send({ error: 'enterprise_unavailable' });
  });

  // ---- CRUD ----
  app.get('/api/center/v1/tenants', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const query = request.query as Record<string, string | undefined>;
    const paged = query['page'] !== undefined || query['pageSize'] !== undefined;
    const page = Number(query['page'] ?? 1);
    const pageSize = Number(query['pageSize'] ?? 10);
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 1_000_000 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100 ||
      (query['status'] && !['active', 'suspended'].includes(query['status'])) ||
      (query['sort'] && !['name', 'status', 'createdAt'].includes(query['sort'])) ||
      (query['order'] && !['asc', 'desc'].includes(query['order']))
    ) {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '企业查询参数无效。' } });
    }
    const count = paged ? await store.count(query) : undefined;
    const pagination = paged
      ? {
          current: Math.min(page, Math.max(1, Math.ceil(count! / pageSize))),
          pageSize,
          total: count!
        }
      : undefined;
    const rows = await store.list(
      query,
      pagination ? { limit: pageSize, offset: (pagination.current - 1) * pageSize } : undefined
    );
    let summaries: Map<string, Record<string, unknown>> | undefined;
    if (paged) {
      try {
        summaries = await store.summaries(
          rows.map((row) => String(row['id'])),
          Boolean(await options.authorizePlatform?.(actor, 'platform.audit.view'))
        );
      } catch (error) {
        request.log.error({ err: error }, 'Enterprise list summary unavailable');
      }
    }
    return reply.send({
      data: rows.map((row) => ({
        ...tenantWire(row),
        ...(paged
          ? {
              summary: summaries?.get(String(row['id'])) ?? null
            }
          : {})
      })),
      ...(pagination ? { pagination } : {})
    });
  });

  app.post('/api/center/v1/tenants', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = String(body['name'] ?? '').trim();
    if (name === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '请输入企业名称。' } });
    }
    const id = newEntityId();
    const inserted = await store.create(id, name, actor.userId);
    return reply.code(201).send(tenantWire(inserted));
  });

  app.post('/api/center/v1/tenants/update', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    if (id === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业标识。' } });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const existing = await store.get(id);
    if (!existing) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Tenant not found.' } });
    }
    const changes: Record<string, unknown> = {};
    const add = (field: string, value: unknown): void => {
      changes[field] = value;
    };
    if (typeof body['name'] === 'string' && body['name'].trim() !== '')
      add('name', body['name'].trim());
    if (typeof body['tenantIdentifier'] === 'string')
      add('tenant_identifier', body['tenantIdentifier']);
    if (typeof body['enterpriseDomain'] === 'string')
      add('enterprise_domain', body['enterpriseDomain']);
    if (Array.isArray(body['managerEmails']))
      add('manager_emails', JSON.stringify(body['managerEmails']));
    if (typeof body['plan'] === 'string') add('plan', body['plan']);
    if (typeof body['region'] === 'string') add('region', body['region']);
    if (typeof body['defaultLanguage'] === 'string')
      add('default_language', body['defaultLanguage']);
    if (typeof body['dataRetentionDays'] === 'number')
      add('data_retention_days', body['dataRetentionDays']);
    if (typeof body['modelGroup'] === 'string') add('model_group', body['modelGroup']);
    if (typeof body['agentVisibility'] === 'string')
      add('agent_visibility', body['agentVisibility']);
    if (typeof body['connectorScope'] === 'string') add('connector_scope', body['connectorScope']);
    if (typeof body['ssoRequired'] === 'boolean') add('sso_required', body['ssoRequired']);
    if (typeof body['apiKeyPolicy'] === 'string') add('api_key_policy', body['apiKeyPolicy']);
    if (typeof body['auditRetentionDays'] === 'number')
      add('audit_retention_days', body['auditRetentionDays']);
    if (typeof body['sensitiveConfigLock'] === 'boolean')
      add('sensitive_config_lock', body['sensitiveConfigLock']);
    if (typeof body['workspaceLimit'] === 'number') add('workspace_limit', body['workspaceLimit']);
    const updated = await store.update(id, changes, actor.userId);
    return reply.send(tenantWire(updated));
  });

  app.post('/api/center/v1/tenants/suspend', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const id = String(body['id'] ?? '').trim();
    if (id === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业标识。' } });
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 1000 || body.acknowledged !== true)
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '请填写冻结原因并确认影响范围。' } });
    const updated = await store.suspend(id, reason, actor.userId);
    if (!updated) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Tenant not found.' } });
    }
    return reply.send({ id, status: 'suspended' });
  });

  // ---- governance config ----
  app.get('/api/center/v1/tenants/governance-config', async (request, reply) => {
    if (!(await requirePermission(request, 'workspace.access', reply))) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    if (id === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业标识。' } });
    }
    const row = await store.get(id);
    if (!row) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Tenant not found.' } });
    }
    return reply.send(governanceWire(row));
  });

  app.post('/api/center/v1/tenants/governance-config/update', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    if (id === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业标识。' } });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const existing = await store.get(id);
    if (!existing) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Tenant not found.' } });
    }
    const changes: Record<string, unknown> = {};
    const add = (field: string, value: unknown): void => {
      changes[field] = value;
    };
    if (typeof body['tenantIdentifier'] === 'string')
      add('tenant_identifier', body['tenantIdentifier']);
    if (typeof body['enterpriseDomain'] === 'string')
      add('enterprise_domain', body['enterpriseDomain']);
    if (Array.isArray(body['managerEmails']))
      add('manager_emails', JSON.stringify(body['managerEmails']));
    if (typeof body['plan'] === 'string') add('plan', body['plan']);
    if (typeof body['region'] === 'string') add('region', body['region']);
    if (typeof body['defaultLanguage'] === 'string')
      add('default_language', body['defaultLanguage']);
    if (typeof body['dataRetentionDays'] === 'number')
      add('data_retention_days', body['dataRetentionDays']);
    if (typeof body['workspaceLimit'] === 'number') add('workspace_limit', body['workspaceLimit']);
    if (typeof body['modelGroup'] === 'string') add('model_group', body['modelGroup']);
    if (typeof body['agentVisibility'] === 'string')
      add('agent_visibility', body['agentVisibility']);
    if (typeof body['connectorScope'] === 'string') add('connector_scope', body['connectorScope']);
    if (typeof body['ssoRequired'] === 'boolean') add('sso_required', body['ssoRequired']);
    if (typeof body['apiKeyPolicy'] === 'string') add('api_key_policy', body['apiKeyPolicy']);
    if (typeof body['auditRetentionDays'] === 'number')
      add('audit_retention_days', body['auditRetentionDays']);
    if (typeof body['sensitiveConfigLock'] === 'boolean')
      add('sensitive_config_lock', body['sensitiveConfigLock']);
    const updated = await store.update(id, changes, actor.userId);
    return reply.send(governanceWire(updated));
  });

  // ---- quota ----
  app.get('/api/center/v1/tenants/quota', async (request, reply) => {
    if (!(await requirePermission(request, 'workspace.access', reply))) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    if (id === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业标识。' } });
    }
    try {
      const row = await store.quota(id);
      if (!row)
        return reply.code(404).send({ error: { code: 'not_found', message: 'Tenant not found.' } });
      return reply.send(quotaWire(row));
    } catch (error) {
      if (error instanceof MonthlyBudgetError)
        return reply
          .code(error.httpStatus)
          .send({ error: { code: error.code, message: '配额服务暂不可用。' } });
      throw error;
    }
  });

  app.post('/api/center/v1/tenants/quota/update', async (request, reply) => {
    const actor = await requirePermission(request, 'tenant.manage', reply);
    if (!actor) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    const body = (request.body ?? {}) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!id || !reason || reason.length > 1000 || body.acknowledged !== true)
      return reply.code(400).send({
        error: { code: 'invalid_request', message: '请填写变更原因并确认配额调整影响。' }
      });
    try {
      const updated = await store.updateQuota({ tenantId: id, userId: actor.userId }, body, {
        reason,
        acknowledged: true
      });
      return reply.send(quotaWire(updated));
    } catch (error) {
      if (error instanceof MonthlyBudgetError) {
        return reply.code(error.httpStatus).send({
          error: {
            code: error.code,
            message:
              error.httpStatus === 400
                ? '配额值无效，请检查各项上限和计费周期起始日。'
                : '无法更新企业配额。'
          }
        });
      }
      throw error;
    }
  });
}
