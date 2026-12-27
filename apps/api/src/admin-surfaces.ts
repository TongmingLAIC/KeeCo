import type { AdminDirectoryStore } from './storage/admin-directory-store.js';
import type { OrganizationTeamStore } from './storage/organization-team-store.js';
import type { MonthlyQuotaAdminStore } from './storage/monthly-quota-admin-store.js';
import { listAdminUsers } from './admin-user-directory.js';
import { listLoginEvents, LoginEventQueryError } from './login-events.js';
import { registerOrganizationTeamCommands } from './organization-team-commands.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { MonthlyBudgetError } from '@keeco/usage';
import { registerMonthlyQuotaAdmin } from './monthly-quota-admin.js';
import { listOrganizationMembers, listOrganizationTeams } from './organization-directory.js';

/**
 * Organization member lifecycle, teams with membership, quota policies,
 * billing reference data, audit log, login events, protocol specs. All on
 * the existing identity_users table and migration 0066 tables.
 */

export interface AdminRouteOptions<Tx> {
  directory: AdminDirectoryStore;
  teams: OrganizationTeamStore<Tx>;
  monthly: MonthlyQuotaAdminStore<Tx>;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  authorizePlatform?: (
    actor: { tenantId: string; userId: string },
    permission: string
  ) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

export function registerAdminRoutes<Tx>(
  app: FastifyInstance,
  options: AdminRouteOptions<Tx>
): void {
  const { directory: store, authorize, resolveActor } = options;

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
    if (permission !== '' && !(await authorize(actor, permission))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  const idOf = (request: FastifyRequest): string =>
    String((request.query as { id?: string }).id ?? '').trim();

  /**
   * D7 presentation cut: member/team administration surfaces do not exist in
   * a personal space. The gate answers 404 personal_space (the concept is
   * absent, not forbidden — the frontend hides these pages wholesale), while
   * quota/billing/audit stay reachable as personal self-views.
   */
  const requireOrgActor = async (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = await requirePermission(request, permission, reply);
    if (!actor) return null;
    const kind = await store.tenantKind(actor.tenantId);
    if (kind === 'personal' || kind === 'team') {
      reply.code(404).send({
        error: {
          code: kind === 'team' ? 'team_space' : 'personal_space',
          message: '当前工作空间不提供此组织管理功能。'
        }
      });
      return null;
    }
    return actor;
  };

  // ==================== users ====================
  app.get('/api/v1/users', async (request, reply) => {
    const actor = await requireOrgActor(request, 'workspace.access', reply);
    if (!actor) return reply;
    return listAdminUsers(
      store,
      actor.tenantId,
      request.query as Record<string, unknown>,
      await authorize(actor, 'audit.view')
    );
  });

  app.get('/api/v1/users/account-id', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.create', reply);
    if (!actor) return reply;
    const accountId = await store.accountId(actor.tenantId, idOf(request));
    if (!accountId)
      return reply.code(404).send({
        error: { code: 'account_id_unavailable', message: '无法读取成员的统一账号 ID。' }
      });
    return { accountId };
  });

  app.post('/api/v1/users', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.create', reply);
    if (!actor) return reply;
    return reply.code(409).send({
      error: {
        code: 'member_invitation_required',
        message: '企业成员请通过邀请码或目录同步加入；账号由本人注册或关联，企业不能代建个人账号。'
      }
    });
  });

  app.post('/api/v1/users/delete', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.delete', reply);
    if (!actor) return reply;
    const memberId = idOf(request);
    const changed = await store.changeMember(actor.tenantId, memberId, 'delete');
    if (!changed)
      return reply.code(409).send({
        error: { code: 'member_state_changed', message: '成员不存在或状态已变更，请刷新列表。' }
      });
    return reply.send({ id: memberId, status: 'deleted' });
  });

  app.post('/api/v1/users/suspend', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.suspend', reply);
    if (!actor) return reply;
    const changed = await store.changeMember(actor.tenantId, idOf(request), 'suspend');
    if (!changed)
      return reply.code(409).send({
        error: { code: 'member_state_changed', message: '成员不存在或状态已变更，请刷新列表。' }
      });
    return reply.send({ id: idOf(request), status: 'suspended' });
  });

  app.post('/api/v1/users/restore', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.suspend', reply);
    if (!actor) return reply;
    const changed = await store.changeMember(actor.tenantId, idOf(request), 'restore');
    if (!changed)
      return reply.code(409).send({
        error: { code: 'member_state_changed', message: '成员不存在或状态已变更，请刷新列表。' }
      });
    return reply.send({ id: idOf(request), status: 'active' });
  });

  app.post('/api/v1/users/reset-password', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.create', reply);
    if (!actor) return reply;
    return reply.code(409).send({
      error: { code: 'credential_owner_required', message: '统一账号密码由账号本人管理。' }
    });
  });

  app.get('/api/v1/users/delivery', async (request, reply) => {
    await requireOrgActor(request, 'workspace.access', reply);
    if (reply.sent) return reply;
    return reply.code(409).send({
      error: { code: 'credential_delivery_unavailable', message: '没有可交付的成员临时密码。' }
    });
  });

  app.post('/api/v1/users/clear-login-failures', async (request, reply) => {
    await requireOrgActor(request, 'user.create', reply);
    if (reply.sent) return reply;
    return reply.code(409).send({
      error: { code: 'login_counter_unavailable', message: '当前无法清除成员的登录错误计数。' }
    });
  });

  // ==================== teams ====================
  app.get('/api/v1/identity/members-governance', async (request, reply) => {
    const actor = await requireOrgActor(request, 'user.create', reply);
    if (!actor) return reply;
    try {
      return reply.send(await listOrganizationMembers(store, actor.tenantId));
    } catch (error) {
      if (error instanceof MonthlyBudgetError) {
        return reply.code(error.httpStatus).send({
          error: {
            code: error.code,
            message:
              error.code === 'billing_policy_unavailable'
                ? '请先为此组织配置预算策略，再读取成员额度。'
                : '成员额度读取失败，请检查预算配置。'
          }
        });
      }
      throw error;
    }
  });
  app.get('/api/v1/teams', async (request, reply) => {
    const actor = await requireOrgActor(request, 'workspace.access', reply);
    if (!actor) return reply;
    return reply.send({ data: await listOrganizationTeams(store, actor.tenantId) });
  });

  registerOrganizationTeamCommands(app, options, requireOrgActor);

  registerMonthlyQuotaAdmin(app, options);

  app.post('/api/v1/billing/exchange-rates/sync', async (request, reply) => {
    await requirePermission(request, 'workspace.access', reply);
    if (reply.sent) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });
  app.get('/api/v1/billing/calibrations', async (request, reply) => {
    await requirePermission(request, 'workspace.access', reply);
    if (reply.sent) return reply;
    return reply.send({ data: [] });
  });
  app.get('/api/v1/billing/provider-bills', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const rows = await store.providerBills(actor.tenantId);
    return reply.send({
      data: rows.map((r) => ({
        id: r['id'],
        provider: r['provider'],
        amount: String(r['amount_cents']),
        status: r['status']
      }))
    });
  });
  app.post('/api/v1/billing/provider-bills', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    return reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  });

  // ==================== audit + login events + protocol specs ====================

  app.get('/api/v1/login-events', async (request, reply) => {
    const actor = await requirePermission(request, 'audit.view', reply);
    if (!actor) return reply;
    try {
      return await listLoginEvents(store, actor.tenantId, request.query as Record<string, unknown>);
    } catch (error) {
      if (error instanceof LoginEventQueryError)
        return reply
          .code(400)
          .send({ error: { code: 'invalid_login_event_query', message: error.message } });
      throw error;
    }
  });
}
