import { queryOptions, useQuery } from '@tanstack/react-query';
import type { OfficeComparisonWatch } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth, type AuthUser } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

export const comparisonEndpoint = '/api/v1/documents/comparisons';

export function comparisonOwnerKey(user: AuthUser | null) {
  const subject = authSubjectId(user);
  return subject && hostCapability('resourceChangeFeed')
    ? JSON.stringify([authSubjectKind(user), user?.tenantId, subject])
    : undefined;
}

export function comparisonQuery(ownerKey?: string) {
  return queryOptions({
    queryKey: ['office-comparison-watches', ownerKey],
    enabled: Boolean(ownerKey),
    queryFn: ({ signal }) =>
      apiGet<{ items: OfficeComparisonWatch[] }>(comparisonEndpoint, { signal, cache: 'no-store' }),
    staleTime: 25_000,
    gcTime: 0,
    refetchOnWindowFocus: 'always',
    retry: false
  });
}

export function OfficeComparisonFeed() {
  const { user, status } = useAuth();
  useQuery({
    ...comparisonQuery(status === 'authenticated' ? comparisonOwnerKey(user) : undefined),
    refetchInterval: (query) =>
      query.state.data?.items?.length || query.state.error ? 30_000 : false
  });
  return null;
}
