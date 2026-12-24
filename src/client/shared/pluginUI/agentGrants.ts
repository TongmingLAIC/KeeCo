import { optionalContribution } from './discovery';
import type { QueryOpts } from '@keeco/shared/hooks/querySupport';
import type {
  AgentGrant,
  AgentReleaseProjection,
  ApiError,
  AvailableAgentGrant,
  CreateAgentGrantRequest,
  UpdateAgentGrantRequest
} from '@keeco/shared/api';
import type { UseMutationOptions, UseQueryResult, UseMutationResult } from '@tanstack/react-query';

export interface AgentGrants {
  useAgentReleaseCatalog(
    search?: string,
    options?: QueryOpts<AgentReleaseProjection[]>
  ): UseQueryResult<AgentReleaseProjection[], ApiError>;
  useTenantAgentGrants(
    search?: string,
    options?: QueryOpts<AvailableAgentGrant[]>
  ): UseQueryResult<AvailableAgentGrant[], ApiError>;
  useCreateAgentGrant(
    options?: UseMutationOptions<
      AgentGrant,
      ApiError,
      {
        releaseId: string;
        body: CreateAgentGrantRequest;
      }
    >
  ): UseMutationResult<
    AgentGrant,
    ApiError,
    {
      releaseId: string;
      body: CreateAgentGrantRequest;
    },
    unknown
  >;
  useUpdateAgentGrant(
    options?: UseMutationOptions<
      AgentGrant,
      ApiError,
      {
        grantId: string;
        body: UpdateAgentGrantRequest;
      }
    >
  ): UseMutationResult<
    AgentGrant,
    ApiError,
    {
      grantId: string;
      body: UpdateAgentGrantRequest;
    },
    unknown
  >;
}

export const agentGrants = optionalContribution<AgentGrants>(
  'agent.grants',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/agent.grants.ts',
    { eager: true, import: 'default' }
  )
);
