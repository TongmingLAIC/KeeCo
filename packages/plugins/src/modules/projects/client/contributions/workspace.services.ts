import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import * as directory from '../projectApi';
const services = {
  'project.directory': () => ({
    listProjects: () => directory.listProjects(),
    projectManagementHref: (id: string) => directory.projectManagementHref(id),
    projectHref: (id: string) => directory.projectHref(id),
    announceProjectsChanged: () => directory.announceProjectsChanged()
  })
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'project.directory': ReturnType<(typeof services)['project.directory']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;
