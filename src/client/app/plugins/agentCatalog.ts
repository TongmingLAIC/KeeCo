import type { AgentDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';

export const agentDirectory = optionalWorkspaceService<AgentDirectory>('agent.catalog');
export const useOptionalAgentCatalog = agentDirectory?.useAgentCatalog ?? (() => undefined);
