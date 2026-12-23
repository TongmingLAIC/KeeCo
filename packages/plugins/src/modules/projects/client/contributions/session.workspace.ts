import { projectTabKinds as kinds, isProjectTab } from '../workspace/tabTypes';
import { useProjectWorkspace, type ProjectTab } from '../sessionWorkspace';
import type {
  SessionWorkspaceContribution,
  SessionWorkspaceBinding,
  SessionWorkspaceHost
} from '@keeco/shared/pluginUI/sessionWorkspace';
declare module '@keeco/shared/pluginUI/sessionWorkspace' {
  interface WorkspaceTabTypes {
    project: ProjectTab;
  }
}
function useWorkspace(input: SessionWorkspaceHost): SessionWorkspaceBinding {
  const { tabs } = input;
  const projects = useProjectWorkspace({
    ...input,
    tabs: { ...tabs, tabs: tabs.tabs.filter(isProjectTab) }
  });
  return {
    desktopOnly: (tab) => isProjectTab(tab) && projects.desktopOnly(tab),
    fileHost: projects.fileHost,
    effects: projects.effects,
    renderTab: (tab, actions) => (isProjectTab(tab) ? projects.render(tab, actions) : undefined),
    guide: projects.guide
  };
}
export default { value: { kinds, useWorkspace } satisfies SessionWorkspaceContribution };
