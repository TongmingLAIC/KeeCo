import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import { scopedMemoryApi } from '../api/scopedMemory';
const services = {
  'memory.scopes': () => scopedMemoryApi.scopes
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'memory.scopes': ReturnType<(typeof services)['memory.scopes']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;
