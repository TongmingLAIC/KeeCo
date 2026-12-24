import type { StarmapAgentGroup, StarmapAgentMember } from '@keeco/contracts';

export interface StarmapGroupScope {
  tenantId: string;
  ownerId: string;
}

export const starmapTenantScope = (tenantId: string): StarmapGroupScope => ({
  tenantId,
  ownerId: 'tenant:' + tenantId
});

export const starmapLocalScope = (tenantId: string, ownerId: string): StarmapGroupScope => ({
  tenantId,
  ownerId: 'local-owner:' + ownerId
});

export const starmapNativeMemberId = (agentId: string) => 'agent:' + agentId;

export function starmapCandidateMembers(
  presets: readonly {
    id: string;
    name?: string;
    agent: { agentId: string; installationId: string };
  }[],
  registrations: readonly StarmapAgentMember[] = []
): StarmapAgentMember[] {
  return [
    ...presets.map(({ id, name, agent }) => ({
      id: id === agent.agentId ? starmapNativeMemberId(id) : 'installation:' + agent.installationId,
      name: name || id
    })),
    ...registrations.map(({ id, name }) => ({ id: 'protocol:' + id, name }))
  ];
}

export class StarmapGroupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

export interface AgentGroupStore {
  list(
    scope: StarmapGroupScope,
    members: readonly StarmapAgentMember[]
  ): Promise<StarmapAgentGroup[]>;
  create(
    scope: StarmapGroupScope,
    input: { name: string; memberIds: string[] },
    members: readonly StarmapAgentMember[]
  ): Promise<StarmapAgentGroup>;
  update(
    scope: StarmapGroupScope,
    id: string,
    input: {
      name: string;
      memberIds: string[];
      version: number;
      previousMemberIds?: string[] | undefined;
    },
    members: readonly StarmapAgentMember[]
  ): Promise<StarmapAgentGroup>;
  remove(scope: StarmapGroupScope, id: string, version: number): Promise<void>;
}
