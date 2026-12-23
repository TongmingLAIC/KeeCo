import type { AgentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import {
  useAgent,
  useAgentConstructionRun,
  useAgentConstructionRuns,
  useAgents,
  useCreateAgent,
  useInstallationConfiguration,
  useStartAgentConstruction,
  useUpdateInstallationConfiguration,
  useWorkflows
} from '../hooks/agentLifecycle';
import { agentLifecycleApi } from '../api/agentLifecycle';
import {
  agentMatchesCatalog,
  findAgentGrant,
  presentAgentAuthorization,
  presentAgentEnvironmentStatus,
  presentAgentInspectionStatus,
  presentAgentReleaseStatus,
  presentCatalogRelease,
  presentCatalogSourceLine,
  presentReleaseChannel
} from '../agentWorkflow/model/agentCatalogPresentation';
import {
  importStudioForAgent,
  isPlatformNativeAgent
} from '../agentWorkflow/model/agentStudioAccess';
import { useResolvedAvatarUrl } from '../agentWorkflow/useResolvedAvatarUrl';
import { buildAgentKey } from '../agentWorkflow/authoringIdentity';
import { createInitialAgentSpec } from '../agentWorkflow/model/agentDraftFactory';

export default {
  value: {
    useAgents,
    useAgent,
    useWorkflows,
    useCreateAgent,
    useAgentConstructionRun,
    useAgentConstructionRuns,
    useInstallationConfiguration,
    useUpdateInstallationConfiguration,
    useStartAgentConstruction,
    agentLifecycleApi,
    presentAgentInspectionStatus,
    presentAgentEnvironmentStatus,
    presentAgentReleaseStatus,
    findAgentGrant,
    presentAgentAuthorization,
    presentCatalogRelease,
    presentReleaseChannel,
    presentCatalogSourceLine,
    agentMatchesCatalog,
    isPlatformNativeAgent,
    importStudioForAgent,
    useResolvedAvatarUrl,
    buildAgentKey,
    createInitialAgentSpec
  } satisfies AgentAuthoring
};
