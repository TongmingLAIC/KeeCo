import type { AccountResourceCatalogEntry, StarmapAgentGroup } from '@keeco/contracts';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { pgTransaction } from '@keeco/storage';
import type { WebPluginAdmission } from '../web-plugin-admission.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { readResourceIdentity, type ResourceIdentityMember } from '@keeco/identity';
import {
  StarmapGroupError,
  starmapCandidateMembers,
  starmapTenantScope,
  type AgentGroupStore
} from '@keeco/plugins/composition/libraries/agent-groups';
import {
  enterpriseGroupMembers,
  isSharedAgentTenant,
  listEnterpriseMemberAgents,
  visibleEnterpriseGroups
} from '../enterprise-member-agents.js';
import { httpExecutionPrincipal } from '../execution-binding.js';
import { managementRequestContext } from '../management-credentials.js';
import type { Host } from '../host.js';
import type { SessionAgentProviders } from '@keeco/plugins/composition/libraries/catalog/agent-providers';

export function currentEnterpriseGroupDirectory(
  observed: StarmapAgentGroup[],
  current: readonly AccountResourceCatalogEntry[],
  canManage: boolean
) {
  const visible = visibleEnterpriseGroups(observed, current);
  const byId = new Map(visible.map((group) => [group.id, group]));
  return {
    groups: canManage
      ? observed.map((group) => byId.get(group.id) ?? { ...group, members: [] })
      : visible,
    candidates: enterpriseGroupMembers(current)
  };
}

export function webStarmapAccess(deps: {
  pool: Pool;
  host: Host;
  presets: SessionAgentProviders['list'];
  groups: AgentGroupStore;
  plugins: WebPluginAdmission | null;
  agents?: Omit<Parameters<typeof listEnterpriseMemberAgents>[0], 'pool'>;
}) {
  const { pool, host, groups } = deps;
  const allowed = (member: ResourceIdentityMember) =>
    host.permits({ tenantId: member.tenant_id, userId: member.id }, 'workspace.access');
  const availableAgents = (
    member: ResourceIdentityMember
  ): Promise<AccountResourceCatalogEntry[]> =>
    deps.agents
      ? listEnterpriseMemberAgents({ pool, ...deps.agents }, member)
      : Promise.resolve([]);
  const recheck = async (
    member: ResourceIdentityMember,
    observed: StarmapAgentGroup[],
    canManage: boolean
  ) => {
    if (!(await allowed(member))) return { groups: [], candidates: [] };
    return currentEnterpriseGroupDirectory(observed, await availableAgents(member), canManage);
  };
  return async (request: FastifyRequest) => {
    const session = request.sessionPrincipal;
    if (!session?.accountAuthentication || !session.accountId) return null;
    const proof = { account: session.accountAuthentication, user: session.user };
    const identity = await readResourceIdentity(pool, proof);
    const member = identity?.members.find(
      (row) => row.id === session.user.id && row.tenant_id === session.user.tenantId
    );
    if (!member || !identity || identity.accountId !== session.accountId) return null;
    const plugins = deps.plugins;
    if (!plugins) throw new PluginUnavailableError('织星');
    const use = await plugins.resolve(session.accountAuthentication, 'starmap');
    const manager = managementRequestContext.getStore()?.scope;
    const managerActor = { tenantId: member.tenant_id, userId: member.id };
    const withUse = <T>(work: () => Promise<T>) =>
      pgTransaction(pool, async (client) => {
        await plugins.check(client, use, true);
        if (manager) {
          if (!(await readResourceIdentity(client, proof, true)) || !(await allowed(member)))
            throw new StarmapGroupError(403, 'starmap_access_denied');
          if (request.method !== 'GET' && !(await host.manages(managerActor, 'agent.manage')))
            throw new StarmapGroupError(403, 'starmap_management_denied');
        }
        return work();
      });
    if (manager) {
      if (
        !isSharedAgentTenant(member) ||
        manager.tenantId !== member.tenant_id ||
        manager.userId !== member.id ||
        !(await allowed(member))
      )
        return null;
      const canManage = await host.manages(managerActor, 'agent.manage');
      return {
        withUse,
        scope: starmapTenantScope(member.tenant_id),
        canManage,
        members: async () => enterpriseGroupMembers(await availableAgents(member)),
        recheck: async (observed: StarmapAgentGroup[]) =>
          recheck(member, observed, canManage && (await host.manages(managerActor, 'agent.manage')))
      };
    }

    return {
      withUse,
      scope: { tenantId: member.tenant_id, ownerId: 'account:' + session.accountId },
      canManage: true,
      members: async () =>
        starmapCandidateMembers(await deps.presets(httpExecutionPrincipal(session, host))),
      enterpriseGroups: async () => {
        const discovered = await Promise.all(
          identity.members.filter(isSharedAgentTenant).map(async (source) => {
            if (!(await allowed(source))) return [];
            const initial = await availableAgents(source);
            if (!initial.length) return [];
            const result = await groups.list(
              starmapTenantScope(source.tenant_id),
              enterpriseGroupMembers(initial)
            );
            if (!result.some((group) => group.members.length)) return [];
            const visible = await recheck(source, result, false);
            return visible.groups.map((group) => ({ group, source }));
          })
        );
        const live = await readResourceIdentity(pool, proof);
        if (!live || live.accountId !== session.accountId) return [];
        const current = new Set(
          await Promise.all(
            live.members
              .filter(isSharedAgentTenant)
              .map(async (source) => ((await allowed(source)) ? source.id : null))
          )
        );
        return discovered
          .flat()
          .filter(({ source }) => current.has(source.id))
          .map(({ group, source }) => ({
            ...group,
            source: { id: source.tenant_id, name: source.name }
          }));
      }
    };
  };
}
