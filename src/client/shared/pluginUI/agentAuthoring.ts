import { optionalContribution } from './discovery';
import type { AssetLocalization, AssetText } from '@keeco/contracts';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import type { Workflow } from '@keeco/shared/api/types/workflow';
import type { ApiError } from '@keeco/shared/api/errors';
import type {
  Agent,
  AgentConstructionSource,
  AgentDraft,
  ConstructionRun,
  InstallationConfiguration,
  StartAgentConstructionRequest,
  UpdateInstallationConfigurationRequest,
  AgentDeletionCounts,
  AgentDeletionSummary
} from '@keeco/shared/api/types/agentLifecycle';
import type { AgentSpec } from '@keeco/contracts/graph-definition';
import type {
  UseMutationOptions,
  UseQueryOptions,
  UseQueryResult,
  UseMutationResult
} from '@tanstack/react-query';
interface InitialAgentSpecInput extends Omit<AssetLocalization, 'name'> {
  key: string;
  name: import('@keeco/contracts').AssetText;
  goal: string;
  sandbox: boolean;
}
export type AgentImportStudioKind = 'git' | 'source';
type QueryOptions<T> = Omit<UseQueryOptions<T, ApiError>, 'queryKey' | 'queryFn'>;

export interface AgentAuthoring {
  useAgents(options?: QueryOptions<Agent[]>): UseQueryResult<Agent[], ApiError>;
  useAgent(agentId?: string, options?: QueryOptions<Agent>): UseQueryResult<Agent, ApiError>;
  useWorkflows(options?: QueryOptions<Workflow[]>): UseQueryResult<Workflow[], ApiError>;
  useCreateAgent(
    options?: UseMutationOptions<
      Agent,
      ApiError,
      {
        name: import('@keeco/contracts').AssetText;
        spec: AgentSpec;
        boundWorkflowId?: string | null;
        avatarRef?: string | null;
      }
    >
  ): UseMutationResult<
    Agent,
    ApiError,
    {
      name: AssetText;
      spec: AgentSpec;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    },
    unknown
  >;
  useAgentConstructionRun(
    agentId?: string,
    runId?: string,
    options?: QueryOptions<ConstructionRun>
  ): UseQueryResult<ConstructionRun, ApiError>;
  useAgentConstructionRuns(
    agentId?: string,
    sourceKind?: AgentConstructionSource['kind'],
    options?: QueryOptions<ConstructionRun[]>
  ): UseQueryResult<ConstructionRun[], ApiError>;
  useInstallationConfiguration(
    installationId?: string,
    environmentId?: string,
    options?: QueryOptions<InstallationConfiguration>
  ): UseQueryResult<InstallationConfiguration, ApiError>;
  useUpdateInstallationConfiguration(
    options?: UseMutationOptions<
      InstallationConfiguration,
      ApiError,
      {
        installationId: string;
        body: UpdateInstallationConfigurationRequest;
      }
    >
  ): UseMutationResult<
    InstallationConfiguration,
    ApiError,
    {
      installationId: string;
      body: UpdateInstallationConfigurationRequest;
    },
    unknown
  >;
  useStartAgentConstruction(
    options?: UseMutationOptions<
      ConstructionRun,
      ApiError,
      {
        agentId: string;
        body: StartAgentConstructionRequest;
      }
    >
  ): UseMutationResult<
    ConstructionRun,
    ApiError,
    {
      agentId: string;
      body: StartAgentConstructionRequest;
    },
    unknown
  >;
  agentLifecycleApi: {
    getDeletionPreview: (agentId: string) => Promise<AgentDeletionCounts>;
    deleteAgent: (agentId: string) => Promise<AgentDeletionSummary>;
    getDraft: (agentId: string) => Promise<AgentDraft>;
    installRelease: (
      agentId: string,
      releaseId: string
    ) => Promise<{
      id: string;
      agentId: string;
      releaseId: string;
    }>;
  };
  presentAgentInspectionStatus(status: Agent['inspectionStatus']): {
    label: string;
    color?: string;
  };
  presentAgentEnvironmentStatus(status: Agent['environmentStatus']): {
    label: string;
    color?: string;
  };
  presentAgentReleaseStatus(status: Agent['releaseStatus']): {
    label: string;
    color?: string;
  };
  findAgentGrant(
    agentId: string,
    grants: AvailableAgentGrant[] | undefined
  ): AvailableAgentGrant | undefined;
  presentAgentAuthorization(
    agentId: string,
    grants: AvailableAgentGrant[] | undefined
  ): {
    label: string;
    color?: string;
    detail?: string;
  };
  presentCatalogRelease(status: Agent['releaseStatus']): string;
  presentReleaseChannel(status: Agent['releaseStatus']): string;
  presentCatalogSourceLine(agent: Agent): string;
  agentMatchesCatalog(
    agent: Agent,
    filter: {
      keyword: string;
      source: string;
      release: string;
    }
  ): boolean;
  isPlatformNativeAgent(sourceKind: Agent['sourceKind']): sourceKind is 'native' | undefined;
  importStudioForAgent(sourceKind: Agent['sourceKind']): AgentImportStudioKind | undefined;
  useResolvedAvatarUrl(avatarRef: string | null | undefined): string | undefined;
  buildAgentKey(name: string): string;
  createInitialAgentSpec(input: InitialAgentSpecInput): AgentSpec;
}

export const agentAuthoring = optionalContribution<AgentAuthoring>(
  'agent.authoring',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/agent.authoring.ts',
    { eager: true, import: 'default' }
  )
);
