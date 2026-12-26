import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFileTreeContribution } from '@keeco/shared/pluginUI/workspaceFileTree';
import { ProjectFilesNavigation } from '../workspace/ProjectFilesNavigation';

export default {
  value: { Navigation: ProjectFilesNavigation } satisfies WorkspaceFileTreeContribution
} satisfies Contribution<WorkspaceFileTreeContribution>;
