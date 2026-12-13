import {
  localizedAssetField,
  type AccountResourceCatalog,
  type AccountResourceCatalogEntry,
  type AccountResourceCommand
} from '@keeco/contracts';
import { apiRequest } from '@keeco/shared/api/client';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';

export type ResourceConnection = AccountConnectionView['connections'][number];

export const isResourceConnectionAvailable = (connection: ResourceConnection) =>
  connection.state === 'connected' && connection.availability === 'available';

export function accountResourceDisplay(resource: AccountResourceCatalogEntry, language: string) {
  return {
    ...assetDisplayView(resource, language),
    providerName: localizedAssetField({ name: resource.providerName }, 'name', language)
  };
}

export const requestResource = <T>(
  connectionId: string,
  action: AccountResourceCommand['action'],
  input: unknown = {},
  signal?: AbortSignal
) =>
  apiRequest<T>(`/api/v1/account/resources/${action}`, {
    method: 'POST',
    body: { connectionId, input },
    tolerate401: true,
    ...(signal ? { signal } : {})
  });

export function accountResourceCatalogOptions(connection: ResourceConnection) {
  return {
    queryKey: [
      'account-resources',
      connection.id,
      connection.accountId,
      connection.deviceId,
      connection.instanceId,
      connection.enterprises?.map(({ id }) => id).sort()
    ],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      requestResource<AccountResourceCatalog>(
        connection.id,
        'catalog',
        { includeEnterpriseCapabilities: true },
        signal
      ),
    retry: false as const,
    staleTime: 15_000,
    refetchInterval: 30_000
  };
}
