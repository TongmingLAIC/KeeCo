import { lazy } from 'react';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceProjectDetailsContribution } from '@keeco/shared/pluginUI/workspaceProjectDetails';

const ProjectDetails = lazy(() =>
  import('../pages/ProjectViews').then((module) => ({ default: module.ProjectDetails }))
);

export default {
  value: { ProjectDetails } satisfies WorkspaceProjectDetailsContribution
} satisfies Contribution<WorkspaceProjectDetailsContribution>;
