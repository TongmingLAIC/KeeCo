import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type {
  WorkspaceTabContribution,
  TabPresentation
} from '@keeco/shared/pluginUI/workspaceTabs';
import type { TabIdentity } from '@keeco/shared/pluginUI/sessionWorkspace';

const extensions = discoverContributions<WorkspaceTabContribution>(
  'workspace.tabs',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.tabs.ts',
    { eager: true, import: 'default' }
  )
);
export const coreTools = ['changes', 'goals', 'participants', 'collaboration', 'fork', 'start'];
const reserved = new Set([
  ...coreTools,
  'session-agent',
  'plugin',
  'resource',
  'artifact',
  'document',
  'file'
]);
const providers = uniqueEntries(
  'workspace.tabs',
  extensions.flatMap((provider) =>
    provider.kinds.map((kind) => {
      if (reserved.has(kind)) throw new Error('Reserved workspace tab: ' + kind);
      return [kind, provider] as const;
    })
  )
);
export const workspaceTools = uniqueEntries(
  'workspace.tabs.tools',
  extensions.flatMap((provider) =>
    (provider.tools ?? []).map((tool) => {
      if (!provider.kinds.includes(tool.kind))
        throw new Error('Unknown workspace tool: ' + tool.kind);
      return [tool.kind, tool] as const;
    })
  )
);

export function workspaceTabProvider(kind: string) {
  return providers.get(kind);
}
export function tabPresentation(
  tab: TabIdentity,
  peers: readonly TabIdentity[] = []
): TabPresentation {
  return providers.get(tab.kind)?.present?.(tab, peers) ?? {};
}
