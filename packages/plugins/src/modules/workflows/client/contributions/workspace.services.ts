import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import { runtimeExecutionsApi } from '../api/endpoints';

declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'workflow.executions': typeof runtimeExecutionsApi;
  }
}

export default {
  value: { 'workflow.executions': () => runtimeExecutionsApi }
} satisfies Contribution<WorkspaceFactories>;
