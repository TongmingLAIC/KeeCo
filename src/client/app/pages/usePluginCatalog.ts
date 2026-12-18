import type { CatalogCategory } from '../workspace/capabilitySections';
import { loadPublishedPluginResources, type PublishedPluginKind } from './publishedPluginResources';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import type { CatalogInstall } from './capabilityInventory';
import { loadStandardPluginPackages } from './standardPluginPackages';
import { useSessionPluginCatalog } from '../plugins/catalog/useSessionPlugins';
import { packageOrigin } from './capabilityOrigin';
import type { PluginPackage } from './pluginLibraryPresentation';

export function useSessionGrantRequired(enabled: boolean) {
  const { user } = useAuth();
  const checkGrants = enabled && !isLocalOwner(user);
  const catalog = useSessionPluginCatalog(checkGrants);
  if (!checkGrants || !catalog.isSuccess) return () => false;
  const blocked = new Set<string>();
  const ready = new Set<string>();
  for (const item of catalog.data.items ?? []) {
    const doc = item.cordisDocument;
    const name = item.composition?.name;
    if (
      !name ||
      doc?.product.sourceNamespace !== 'bundled' ||
      doc.product.publisherOrigin !== 'first-party'
    )
      continue;
    if (doc.context.admission === 'session_available') ready.add(name);
    if (doc.context.admissionReason === 'enterprise_grant_required') blocked.add(name);
  }
  return (pkg: PluginPackage) =>
    packageOrigin(pkg) === 'builtin' && blocked.has(pkg.packageKey) && !ready.has(pkg.packageKey);
}

export function usePluginCatalog(
  inventoryCategory: 'skills' | 'mcp' | null,
  skillList: boolean,
  enabled = true
) {
  const { user } = useAuth();
  const key = ['plugin-installations', authSubjectId(user), user?.tenantId];
  return useQuery({
    enabled,
    queryKey: [...key, inventoryCategory, skillList],
    retry: false,
    queryFn: async ({ signal }) => {
      const [packages, installations, capabilities] = await Promise.all([
        loadStandardPluginPackages(signal),
        skillList
          ? []
          : apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', {
              signal,
              ...(inventoryCategory ? { query: { inventory: inventoryCategory } } : {})
            }),
        apiGet<{ import: boolean; catalog: boolean }>('/api/v1/standard-plugins/capabilities', {
          signal
        }).catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 403)
            return { import: false, catalog: true };
          throw cause;
        })
      ]);
      return {
        packages: packages.packages,
        offers: packages.offers,
        connections: packages.connections,
        capabilities,
        installations: installations.filter(
          (row) => row.installation.observedState !== 'tombstoned'
        )
      };
    }
  });
}

export function usePublishedCatalog(
  category: CatalogCategory,
  skillList: boolean,
  resourceKinds: PublishedPluginKind[],
  enabled = true
) {
  const { user } = useAuth();
  const resourceScope = [
    'published-plugin-resources',
    authSubjectId(user) ?? '',
    user?.tenantId ?? ''
  ];
  const resources = useQuery({
    queryKey: [...resourceScope, category, skillList, ...resourceKinds],
    enabled:
      enabled &&
      !!user &&
      resourceKinds.length > 0 &&
      !user.unavailableFeatures?.includes('publishedPluginResources'),
    retry: false,
    queryFn: ({ signal }) => loadPublishedPluginResources(resourceKinds, signal, !skillList)
  });
  return { resources, resourceScope };
}
