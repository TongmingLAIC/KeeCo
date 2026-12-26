import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceProjectDetailsContribution } from '@keeco/shared/pluginUI/workspaceProjectDetails';
import { ProjectDetails } from '../pages/ProjectViews';

export default {
  value: { ProjectDetails } satisfies WorkspaceProjectDetailsContribution
} satisfies Contribution<WorkspaceProjectDetailsContribution>;
