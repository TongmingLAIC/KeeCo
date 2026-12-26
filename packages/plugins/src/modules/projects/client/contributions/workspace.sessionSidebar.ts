import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceSessionSidebarContribution } from '@keeco/shared/pluginUI/workspaceSessionSidebar';
import { SidebarProjects } from '../navigation/ProjectNavigation';
import { useProjectsCatalog } from '../session/ProjectControls';
import { projectNavigationGroups } from '../session/projectNavigationGroups';

export default {
  value: {
    Sidebar: SidebarProjects,
    useProjectsCatalog,
    projectNavigationGroups
  } satisfies WorkspaceSessionSidebarContribution
} satisfies Contribution<WorkspaceSessionSidebarContribution>;
