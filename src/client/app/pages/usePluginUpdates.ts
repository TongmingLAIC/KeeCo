import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';

/** Advisory UI query only. A catalog outage must never gate navigation or execution. */
export function usePluginUpdates(visible: boolean) {
  const { user, status } = useAuth();
  const owner = authSubjectId(user);
  return useQuery({
    queryKey: ['plugin-installations', owner, user?.tenantId, 'updates'],
    queryFn: ({ signal }) =>
      apiGet<{ packageKeys: string[] }>('/api/v1/standard-plugins/updates', {
        signal,
        inheritTenantScope: false
      }),
    enabled:
      visible &&
      status === 'authenticated' &&
      !!owner &&
      !user?.unavailableFeatures?.includes('pluginUpdates'),
    staleTime: 60_000,
    refetchInterval: ({ state }) => (state.error ? false : 300_000),
    retry: false
  });
}
