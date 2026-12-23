import { lazy } from 'react';
import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceResourceContribution } from '@keeco/shared/pluginUI/workspaceResource';

/** Built-in resource providers register trusted renderers separately from persisted descriptors. */
export interface WorkspaceResourceTab {
  key: string;
  kind: 'resource';
  provider: string;
  resourceId: string;
  title: string;
  version: 1;
}

export const workspaceResources = discoverContributions<WorkspaceResourceContribution>(
  'workspace.resource',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.resource.ts',
    { eager: true, import: 'default' }
  )
).map((item) => ({ ...item, View: lazy(item.load) }));
const policies = uniqueEntries(
  'workspace.resource',
  workspaceResources.map((item) => [item.id, item] as const)
);

export function workspaceResourcePolicy(id: string) {
  return policies.get(id);
}
function resourceTab(provider: string, resourceId: string, title: string): WorkspaceResourceTab {
  return {
    key: `resource:${provider}:${resourceId}`,
    kind: 'resource',
    provider,
    resourceId,
    title,
    version: 1
  };
}
export function readResourceTab(input: unknown): WorkspaceResourceTab | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (
    value.version !== 1 ||
    typeof value.provider !== 'string' ||
    typeof value.resourceId !== 'string' ||
    typeof value.title !== 'string' ||
    !value.title ||
    value.title.length > 1024
  )
    return;
  if (!workspaceResourcePolicy(value.provider)?.validateId(value.resourceId)) return;
  return resourceTab(value.provider, value.resourceId, value.title);
}
