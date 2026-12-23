import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import { useAgentCatalog } from '../hooks/catalog';
import { agentExecutionsApi } from '../api/endpoints';
const services = {
  'agent.executions': () => agentExecutionsApi,
  'agent.catalog': () => ({ useAgentCatalog })
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'agent.executions': typeof agentExecutionsApi;
    'agent.catalog': ReturnType<(typeof services)['agent.catalog']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;
