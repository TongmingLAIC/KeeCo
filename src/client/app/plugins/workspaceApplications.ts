import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export const workspaceApplications = contributionEntries<WorkspaceApplication>(
  'route.application',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/route.application.ts',
    { eager: true, import: 'default' }
  )
).map(({ order, value }) => ({
  order,
  ...value,
  matches: value.matches ?? ((path: string) => path === value.identity.href)
}));

export function workspaceMenuIds(
  group: 'work' | 'personal',
  core: readonly { id: string; order: number }[]
) {
  return [...core, ...workspaceApplications.filter((app) => app.menu === group)]
    .sort((a, b) => a.order - b.order)
    .map((app) => app.id);
}
