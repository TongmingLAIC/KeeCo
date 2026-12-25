import { contributionEntries, uniqueEntries } from './discovery';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Shipped providers declare their own contracts.
export interface WorkspaceServices {}
export type WorkspaceFactories = { [K in keyof WorkspaceServices]?: () => WorkspaceServices[K] };

const entries = contributionEntries<WorkspaceFactories>(
  'workspace.services',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.services.ts',
    { eager: true, import: 'default' }
  )
);
const providers = uniqueEntries<() => unknown>(
  'workspace.services',
  entries.flatMap(({ value, owner }) =>
    Object.entries(value).map(([key, factory]) => {
      if (typeof factory !== 'function')
        throw new Error('Invalid workspace service: ' + owner + '/' + key);
      return [key, factory] as const;
    })
  )
);

export function optionalWorkspaceService<Service>(key: string): Service | undefined {
  return providers.get(key)?.() as Service | undefined;
}
