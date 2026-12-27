import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { OrganizationTeamStore } from './storage/organization-team-store.js';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { billingPeriod, formatPicos, MonthlyBudgetError } from '@keeco/usage';
import type { ManagementAuthorization } from './storage/management-authorization.js';
import { organizationTeamView } from './organization-directory.js';

type Actor = { tenantId: string; userId: string };
type Gate = (req: FastifyRequest, perm: string, reply: FastifyReply) => Promise<Actor | null>;
class TeamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
const missing = () =>
  new TeamError(404, 'not_found', 'Team or member is unavailable in this organization.');
const invalid = (message: string) => new TeamError(400, 'invalid_request', message);
const units = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const fields = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  description: z.string().max(4000).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  parentTeamId: z.string().optional(),
  monthlyTokenLimit: units,
  monthlyCostLimitCents: units,
  memberMonthlyTokenLimit: units,
  memberMonthlyCostLimitCents: units
});
const limits = {
  monthlyTokenLimit: 'monthly_token_limit',
  monthlyCostLimitCents: 'monthly_cost_limit',
  memberMonthlyTokenLimit: 'member_monthly_token_limit',
  memberMonthlyCostLimitCents: 'member_monthly_cost_limit'
} as const;

function target(req: FastifyRequest, bodyKey: string, queryKey: string): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const query = req.query as Record<string, unknown>;
  if (
    body[bodyKey] !== undefined &&
    query[queryKey] !== undefined &&
    body[bodyKey] !== query[queryKey]
  )
    throw invalid('标识不一致。');
  const id = body[bodyKey] ?? query[queryKey];
  if (typeof id !== 'string' || !id) throw invalid('缺少标识。');
  return id;
}

async function validateParent<Tx>(
  store: OrganizationTeamStore<Tx>,
  client: Tx,
  tenantId: string,
  id: string,
  parent: string | null
) {
  // Both manual commands and directory synchronization hold the tenant organization lock.
  const rows = (await store.execute(client, 'parents', [tenantId])).rows;
  const parents = new Map(rows.map((row) => [row.id, row.parent_team_id]));
  if (parent && !parents.has(parent)) throw missing();
  parents.set(id, parent);
  for (const rowId of parents.keys()) {
    let current: string | null = rowId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      current = parents.get(current) ?? null;
    }
    if (seen.has(id) && (current || seen.size > 5)) throw invalid('团队不能成环或超过 5 层。');
  }
}

export function registerOrganizationTeamCommands<Tx>(
  app: FastifyInstance,
  options: ManagementAuthorization & { teams: OrganizationTeamStore<Tx> },
  gate: Gate
) {
  const store = options.teams;
  const budget = store.budget;
  const command = (
    path: string,
    work: (req: FastifyRequest, client: Tx, actor: Actor) => Promise<unknown>,
    status = 200,
    handlesQuota = false
  ) => {
    app.post(path, async (req, reply) => {
      const actor = await gate(req, 'team.manage', reply);
      if (!actor) return reply;
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (
        handlesQuota &&
        Object.keys(limits).some((key) => body[key] !== undefined) &&
        !(await options.authorize(actor, 'quota.manage'))
      )
        return reply
          .code(403)
          .send({ error: { code: 'forbidden', message: '需要额度管理权限。' } });
      try {
        const result = await store.transaction(actor.tenantId, async (client) => {
          await store.execute(client, 'organizationLock', [`org-sync:${actor.tenantId}`]);
          await store.execute(client, 'budgetLock', [actor.tenantId]);
          return work(req, client, actor);
        });
        return reply.code(status).send(result);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .code(400)
            .send({ error: { code: 'invalid_request', message: '成员列表无效。' } });
        if (error instanceof TeamError)
          return reply
            .code(error.status)
            .send({ error: { code: error.code, message: error.message } });
        if (error instanceof MonthlyBudgetError)
          return reply.code(error.httpStatus).send({ error: { code: error.code } });
        if ((error as { constraint?: string }).constraint === 'teams_sibling_name')
          return reply.code(409).send({
            error: {
              code: 'team_name_conflict',
              message: 'team name already exists under the same parent'
            }
          });
        throw error;
      }
    });
  };
  async function audit(client: Tx, actor: Actor, teamId: string, action: string, details: unknown) {
    await store.execute(client, 'audit', [
      newEntityId(),
      actor.tenantId,
      actor.userId,
      action,
      teamId,
      JSON.stringify(details)
    ]);
  }
  const updateTeam = (create: boolean) => async (req: FastifyRequest, client: Tx, actor: Actor) => {
    const parsed = fields.safeParse(req.body);
    if (!parsed.success || (create && !parsed.data.name)) throw invalid('请核对团队名称和额度。');
    const body = parsed.data;
    const id = create ? newEntityId() : target(req, 'id', 'teamId');
    const previous = create
      ? undefined
      : (await store.execute(client, 'getTeam', [id, actor.tenantId])).rows[0];
    if (!create && !previous) throw missing();
    const hasLimits = Object.keys(limits).some(
      (key) => body[key as keyof typeof limits] !== undefined
    );
    if (body.parentTeamId !== undefined)
      await validateParent(store, client, actor.tenantId, id, body.parentTeamId || null);
    if (create)
      await store.execute(client, 'insertTeam', [
        id,
        actor.tenantId,
        body.name,
        actor.userId,
        body.parentTeamId || null
      ]);
    const changes: Record<string, unknown> = {};
    for (const [key, column] of Object.entries({
      name: 'name',
      status: 'status',
      description: 'description',
      parentTeamId: 'parent_team_id',
      ...limits
    })) {
      const value = body[key as keyof typeof body];
      if (value === undefined) continue;
      changes[column] =
        key === 'parentTeamId'
          ? value || null
          : key.endsWith('Cents')
            ? formatPicos(BigInt(value as number) * 10_000_000_000n)
            : value;
    }
    if (Object.keys(changes).length) await store.update(client, id, actor.tenantId, changes);
    if (
      !create &&
      (hasLimits ||
        body.parentTeamId !== undefined ||
        (body.status !== undefined && body.status !== previous?.status))
    ) {
      const period = (await store.execute(client, 'cycleDay', [actor.tenantId])).rows[0];
      if (!period && hasLimits) throw new MonthlyBudgetError('billing_policy_unavailable', 503);
      if (period) {
        const affectedTeams = (
          await store.execute(client, 'descendants', [id, actor.tenantId])
        ).rows.map((row) => row.id);
        const changesHierarchy = body.parentTeamId !== undefined || body.status !== undefined;
        if (
          changesHierarchy ||
          body.memberMonthlyTokenLimit !== undefined ||
          body.memberMonthlyCostLimitCents !== undefined
        ) {
          const memberIds = (
            await store.execute(client, 'primaryMembers', [affectedTeams])
          ).rows.map((r) => r.user_id);
          await budget.refreshCurrentLimitsInTransaction(client, actor.tenantId, {
            tenant: false,
            members: true,
            memberIds
          });
        }
        // Existing team snapshots carry consumption and holds; only their limits follow the current hierarchy.
        if (
          changesHierarchy ||
          body.monthlyTokenLimit !== undefined ||
          body.monthlyCostLimitCents !== undefined
        )
          await store.execute(client, 'refreshTeamLimits', [
            actor.tenantId,
            billingPeriod(new Date(), period.billing_cycle_day).key,
            affectedTeams
          ]);
      }
    }
    await audit(client, actor, id, create ? 'team.create' : 'team.update', body);
    return (await store.teamRows(client, actor.tenantId, id)).map(organizationTeamView)[0];
  };
  command('/api/v1/teams', updateTeam(true), 201, true);
  command('/api/v1/teams/update', updateTeam(false), 200, true);
  command('/api/v1/teams/delete', async (req, client, actor) => {
    const id = target(req, 'id', 'teamId');
    const team = await store.execute(client, 'existsTeam', [id, actor.tenantId]);
    if (!team.rowCount) throw missing();
    const linked = await store.execute(client, 'hasDependents', [id]);
    if (linked.rowCount) throw new TeamError(409, 'team_in_use', '请先移出成员及下级团队。');
    await store.execute(client, 'deleteTeam', [id, actor.tenantId]);
    await audit(client, actor, id, 'team.delete', {});
    return { id, status: 'deleted' };
  });

  const membership = (remove: boolean) => async (req: FastifyRequest, client: Tx, actor: Actor) => {
    const teamId = target(req, 'teamId', 'teamId');
    const body = (req.body ?? {}) as Record<string, unknown>;
    // The legacy single-member command manages an association only. The team's
    // directory form explicitly selects a primary department using userIds.
    const primary = !remove && Array.isArray(body.userIds);
    const members = primary
      ? z.array(z.string().min(1)).min(1).max(200).parse(body.userIds)
      : [target(req, 'userId', 'userId')];
    const role = body.role ?? 'member';
    if (typeof role !== 'string' || !role.trim() || role.length > 64)
      throw invalid('无效的团队角色。');
    const uniqueUsers = [...new Set(members)];
    const verifyTargets = async () => {
      const team = await store.execute(client, 'verifyTeam', [
        teamId,
        actor.tenantId,
        remove || !primary
      ]);
      const users = await store.execute(client, 'verifyUsers', [
        uniqueUsers,
        actor.tenantId,
        remove
      ]);
      if (!team.rowCount || users.rowCount !== uniqueUsers.length) throw missing();
    };
    await verifyTargets();
    let changedPrimary = false;
    for (const userId of uniqueUsers) {
      if (remove) {
        const removed = await store.execute(client, 'deleteMember', [teamId, userId]);
        if (!removed.rowCount) throw new TeamError(404, 'not_found', 'team member not found');
        changedPrimary ||= Boolean(removed.rows[0]?.is_primary);
      } else {
        if (primary) await store.execute(client, 'clearPrimary', [actor.tenantId, userId, teamId]);
        await store.execute(client, 'upsertMember', [
          teamId,
          userId,
          role,
          actor.userId,
          primary,
          body.role !== undefined || !primary
        ]);
        changedPrimary ||= primary;
      }
      await store.execute(client, 'detachSync', [actor.tenantId, teamId, userId]);
    }
    if (changedPrimary && (await store.execute(client, 'hasPolicy', [actor.tenantId])).rowCount)
      await budget.refreshCurrentLimitsInTransaction(client, actor.tenantId, {
        tenant: false,
        members: true,
        memberIds: members
      });
    await verifyTargets();
    await audit(
      client,
      actor,
      teamId,
      remove ? 'team.member.remove' : primary ? 'team.member.primary' : 'team.member.add',
      { userIds: members }
    );
    return remove
      ? { teamId, userId: members[0], status: 'removed' }
      : primary
        ? { teamId, memberCount: members.length }
        : { teamId, userId: members[0], role };
  };
  command('/api/v1/teams/members', membership(false), 201);
  command('/api/v1/teams/members/delete', membership(true));
}
