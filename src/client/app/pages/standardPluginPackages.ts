import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import type { CapabilityConnections } from '@keeco/contracts';
import type { CatalogInstall } from './capabilityInventory';
import type { BuiltinOffer, PluginPackage } from './pluginLibraryPresentation';

type Installation = CatalogInstall & ManagedPluginSnapshot;

function currentInstallations(rows: Installation[]) {
  return rows.filter((row) => row.installation.observedState !== 'tombstoned');
}

async function loadInstallations(inventory: 'skills' | 'mcp' | null, signal?: AbortSignal) {
  const rows = await apiGet<Installation[]>('/api/v1/standard-plugins/installations', {
    signal,
    ...(inventory && { query: { inventory } })
  });
  return currentInstallations(rows);
}

export async function loadStandardPluginPackages(
  includeInstallations: boolean,
  signal?: AbortSignal
) {
  const { packages, builtins, connections, installations } = await apiGet<{
    packages: PluginPackage[];
    builtins?: BuiltinOffer[];
    connections?: CapabilityConnections;
    installations?: Installation[];
  }>('/api/v1/standard-plugins/packages', {
    signal,
    ...(includeInstallations && { query: { include: 'installations' } })
  });
  return {
    packages,
    offers: builtins ?? [],
    connections: connections ?? { enterprise: false, community: false },
    installations: installations
      ? currentInstallations(installations)
      : includeInstallations
        ? await loadInstallations(null, signal)
        : undefined
  };
}

export function standardPluginPackageOptions(
  owner: string | undefined,
  tenantId: string | undefined,
  includeInstallations = true
) {
  return queryOptions({
    queryKey: ['plugin-installations', owner, tenantId, 'packages'],
    // Keep the in-flight read when switching between the directory and its details.
    queryFn: () => loadStandardPluginPackages(includeInstallations),
    retry: false,
    staleTime: 30_000
  });
}

export function useStandardPluginPackages(enabled: boolean, includeInstallations = true) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  return useQuery({
    ...standardPluginPackageOptions(owner, user?.tenantId, includeInstallations),
    enabled: enabled && !!owner
  });
}

export function useInstallationOptions(inventory: 'skills' | 'mcp' | null, enabled: boolean) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const client = useQueryClient();
  const scope = ['plugin-installations', owner, user?.tenantId];
  const directory =
    !inventory && enabled
      ? client.getQueryState(standardPluginPackageOptions(owner, user?.tenantId).queryKey)
      : undefined;
  return queryOptions({
    queryKey: [...scope, 'installations', inventory],
    enabled: enabled && !!owner,
    retry: false,
    initialData:
      directory?.status === 'success' && !directory.isInvalidated
        ? directory.data?.installations
        : undefined,
    initialDataUpdatedAt: directory?.dataUpdatedAt,
    queryFn: ({ signal }) => loadInstallations(inventory, signal)
  });
}
