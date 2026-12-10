import {
  assetLocalization,
  localizedAssetField,
  type AccountResourceCatalogEntry,
  type StarmapAgentGroup
} from '@keeco/contracts';
import type { ResourceIdentityMember } from '@keeco/identity';
import type {
  AgentAuthoringService,
  AgentLifecycleService,
  AgentReleaseRecord,
  AgentSpec
} from '@keeco/plugins/agents';
import { starmapNativeMemberId } from '@keeco/plugins/starmap/store';
import { AgentPlatformError } from '@keeco/plugins/agents';
import {
  assertExecutableGraphPlan,
  compileSealedPlan,
  graphRuntimeRequirements,
  type SandboxLaneResolver
} from '@keeco/execution-plane';
import type { Pool } from 'pg';
import { executableAgentConfigs } from './agent-center.js';
import { mayUseAgentCardRelease } from './agent-release-grants.js';

export const isSharedAgentTenant = (member: ResourceIdentityMember) =>
  member.kind === 'team' || member.kind === 'organization';

export const memberResourceSource = (member: ResourceIdentityMember) => ({
  id: member.tenant_id,
  name: member.name,
  kind: member.kind
});

export const mayUseMemberAgentRelease = (
  pool: Pool,
  member: ResourceIdentityMember,
  release: AgentReleaseRecord
) =>
  member.kind === 'organization' && release.audience === 'store'
    ? mayUseAgentCardRelease(
        pool,
        { tenantId: member.tenant_id, userId: member.id },
        release.agentId,
        release.id
      )
    : Promise.resolve(release.audience !== 'personal' || release.createdBy === member.id);

export async function listEnterpriseMemberAgents(
  deps: {
    pool: Pool;
    agents: AgentAuthoringService;
    lifecycle: AgentLifecycleService;
    checkGraph?: (spec: AgentSpec) => void;
  },
  member: ResourceIdentityMember
): Promise<AccountResourceCatalogEntry[]> {
  const executable = await executableAgentConfigs(
    deps.lifecycle,
    member.tenant_id,
    deps.checkGraph,
    member.id,
    (release) => mayUseMemberAgentRelease(deps.pool, member, release)
  );
  const agents: AccountResourceCatalogEntry[] = [];
  for (const agent of await deps.agents.listAgents(member.tenant_id)) {
    if (!executable.has(agent.id)) continue;
    const text = assetLocalization(executable.get(agent.id)?.metadata);
    agents.push({
      id: agent.id,
      ...text,
      name: text.name || assetLocalization(agent).name || agent.id,
      source: memberResourceSource(member)
    });
  }
  return agents;
}

export function enterpriseGroupMembers(agents: readonly AccountResourceCatalogEntry[]) {
  return agents.map((agent) => ({
    id: starmapNativeMemberId(agent.id),
    name: localizedAssetField(agent, 'name')
  }));
}

export function visibleEnterpriseGroups(
  groups: readonly StarmapAgentGroup[],
  currentAgents: readonly AccountResourceCatalogEntry[]
): StarmapAgentGroup[] {
  const visible = new Map(
    enterpriseGroupMembers(currentAgents).map((member) => [member.id, member])
  );
  return groups.flatMap((group) => {
    const members = group.members.flatMap(({ id }) => visible.get(id) ?? []);
    return members.length ? [{ ...group, members }] : [];
  });
}

export const enterpriseAgentGraphCheck = (lane: SandboxLaneResolver) => (spec: AgentSpec) => {
  try {
    const plan = compileSealedPlan(spec);
    assertExecutableGraphPlan(plan);
    graphRuntimeRequirements(plan.definition.executionRequirements, lane);
  } catch {
    throw new AgentPlatformError(
      'agent_graph_unsupported',
      'Graph runtime cannot execute this definition'
    );
  }
};
