import type { CatalogCategory } from '../workspace/capabilitySections';
import { useCallback } from 'react';
import { loadPublishedPluginResources, type PublishedPluginKind } from './publishedPluginResources';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import type { CatalogInstall } from './capabilityInventory';
import { useInstallationOptions, useStandardPluginPackages } from './standardPluginPackages';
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

type CatalogRead = {
  isError: boolean;
  isEnabled: boolean;
  isFetching: boolean;
  refetch(): Promise<unknown>;
};

function useCatalogResult<T>(data: T | undefined, first: CatalogRead, second?: CatalogRead) {
  const isError = first.isError || !!second?.isError;
  const refreshFirst = first.refetch;
  const refreshSecond = second?.refetch;
  const refetch = useCallback(
    () => Promise.all([refreshFirst(), refreshSecond?.()]),
    [refreshFirst, refreshSecond]
  );
  const state = {
    isError,
    isEnabled: first.isEnabled,
    isPending: !isError && data === undefined,
    isFetching: first.isFetching || !!second?.isFetching,
    refetch
  };
  return data !== undefined && !isError
    ? { ...state, isSuccess: true as const, data }
    : { ...state, isSuccess: false as const, data };
}

export function usePluginCatalog(
  inventoryCategory: 'skills' | 'mcp' | null,
  skillList: boolean,
  enabled = true,
  detailKey?: string | null
) {
  const combined = !inventoryCategory && !skillList && !hostCapability('mobileRuntime');
  const packages = useStandardPluginPackages(enabled, combined);
  // Installed detail controls share a single live controlVersion. An uninstalled offer needs only the catalog.
  const separate =
    !skillList &&
    (!combined ||
      (packages.isSuccess &&
        (!packages.data.installations ||
          (!!detailKey &&
            packages.data.installations.some((row) => row.revision.packageKey === detailKey)))));
  const rows = useQuery(useInstallationOptions(inventoryCategory, enabled && separate));
  const installations: CatalogInstall[] | undefined = skillList
    ? []
    : separate
      ? rows.data
      : packages.data?.installations;
  return useCatalogResult(
    packages.data && installations && { ...packages.data, installations },
    packages,
    separate ? rows : undefined
  );
}

export function usePluginImportPermission(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    enabled: enabled && !!authSubjectId(user),
    queryKey: ['plugin-installations', authSubjectId(user), user?.tenantId, 'capabilities'],
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<{ import: boolean; catalog: boolean }>('/api/v1/standard-plugins/capabilities', {
        signal
      }).catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 403)
          return { import: false, catalog: true };
        throw cause;
      })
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
