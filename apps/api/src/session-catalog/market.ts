import type { AppStoreInstallation, CatalogAssetKind, SessionCatalogItem } from '@keeco/contracts';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { isEntityId } from '@keeco/ids';
import type { CatalogReaders, CatalogRow, CatalogSources } from '../session-catalog.js';
import { labels, storeDetail } from './details.js';

const directories = {
  plugin: 'plugins',
  skill: 'skills',
  mcp: 'mcp',
  agent: 'agents',
  workflow: 'workflows',
  model: 'models'
} as const;

function marketStatus(
  itemId: string,
  installations: readonly AppStoreInstallation[] | undefined
): SessionCatalogItem['status'] {
  if (!installations) return 'listed';
  const current = installations.filter(
    (row) => row.itemId === itemId && row.realizationState !== 'uninstalled'
  );
  if (!current.length) return 'not-installed';
  if (
    current.every((row) => row.desiredState === 'disabled' || row.realizationState === 'disabled')
  )
    return 'disabled';
  return 'listed';
}

export function marketReaders(
  sources: CatalogSources,
  wanted: readonly CatalogAssetKind[],
  id?: string
): CatalogReaders {
  const readers: CatalogReaders = {};
  // User search terms stay on the host. Both providers return only directory metadata.
  let community: ReturnType<CatalogSources['community']> | undefined;
  let store: ReturnType<NonNullable<CatalogSources['store']>> | undefined;
  let installations: Promise<AppStoreInstallation[] | undefined> | undefined;
  for (const kind of wanted) {
    if (kind !== 'mcp' && (!id || isEntityId(id))) {
      readers['store.' + kind] = async (actor, unavailable) => {
        const catalog = sources.store && (await (store ??= sources.store(actor)));
        if (!catalog) {
          unavailable('store');
          return [];
        }
        const inventory = await (installations ??= catalog.service
          .listInstallations(catalog.owner)
          .catch(() => {
            unavailable('store-installations');
            return undefined;
          }));
        const results: CatalogRow[] = [];
        let after: string | undefined;
        do {
          const rows: Awaited<ReturnType<typeof catalog.service.browse>> = id
            ? await catalog.service.detail(catalog.owner, id).then(
                (row) => [row],
                (error: unknown) => {
                  if (
                    error instanceof AppStoreError &&
                    (error.code === 'app_store_not_found' || error.code === 'app_store_forbidden')
                  )
                    return [];
                  throw error;
                }
              )
            : await catalog.service.browse(catalog.owner, { kind, limit: 100, after });
          for (const { item, version, catalogListed } of rows) {
            if (
              id &&
              (item.id !== id ||
                item.kind !== kind ||
                (catalogListed === false && kind !== 'skill' && kind !== 'agent'))
            )
              continue;
            results.push({
              kind,
              id: item.id,
              name: item.name,
              description: item.summary,
              ...(id ? { detail: storeDetail(item, version) } : {}),
              revision: version.id,
              status: marketStatus(item.id, inventory),
              url:
                '/market/' +
                directories[kind] +
                '?' +
                new URLSearchParams(
                  kind === 'workflow' || kind === 'model'
                    ? { q: item.name }
                    : { plugin: 'resource:' + item.id }
                )
            });
          }
          after = rows.length === 100 ? rows.at(-1)?.item.id : undefined;
        } while (after);
        return results;
      };
    }
    if (kind === 'workflow' || kind === 'model') continue;
    readers[kind] = async (actor, unavailable) => {
      const catalog = await (community ??= sources.community(actor).catch(() => null));
      if (!catalog) {
        unavailable('community');
        return [];
      }
      const { items } = await catalog.search(
        { tenantId: actor.tenantId, subjectId: actor.userId },
        { category: directories[kind], locale: 'zh-CN', q: '' }
      );
      return items
        .filter((row) => !id || row.id === id)
        .map((row) => ({
          kind,
          id: row.id,
          name: row.name,
          description: row.summary ?? '',
          keywords: row.tags,
          ...(id
            ? {
                detail: {
                  tags: labels(row.tags),
                  distribution: 'community',
                  ...(row.version ? { version: row.version } : {}),
                  ...(row.publisher?.label ? { publisher: row.publisher.label } : {})
                }
              }
            : {}),
          status: 'listed',
          url: row.detailUrl,
          ...(row.version ? { revision: row.version } : {})
        }));
    };
  }
  return readers;
}
