import type { ProjectTab } from '../sessionWorkspace';
import type { TabIdentity } from '@keeco/shared/pluginUI/sessionWorkspace';
export const projectTabKinds = [
  'repository-comparison',
  'repository-review',
  'project-file',
  'git',
  'project-files',
  'project-environment',
  'project-capability',
  'project-reference'
] as const satisfies readonly ProjectTab['kind'][];
export function isProjectTab(tab: TabIdentity): tab is ProjectTab {
  return projectTabKinds.some((kind) => kind === tab.kind);
}
