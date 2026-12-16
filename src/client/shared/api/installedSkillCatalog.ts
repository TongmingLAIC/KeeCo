import { useQuery } from '@tanstack/react-query';
import type { InstalledSkillCatalog } from '@keeco/contracts';
import { useAuth } from '../auth';
import { authSubjectId } from '../auth/subject';
import { apiGet } from './client';

import { installedSkillCatalogKey } from '../hooks/queryKeys';
export { installedSkillCatalogKey };
export function readInstalledSkillCatalog(signal?: AbortSignal) {
  return apiGet<InstalledSkillCatalog>('/api/v1/skill/installed', { signal });
}
export function useInstalledSkillCatalog(
  enabled: boolean,
  refresh: { refetchOnMount?: 'always'; refetchOnWindowFocus?: 'always' } = {}
) {
  const { user } = useAuth();
  return useQuery({
    queryKey: [...installedSkillCatalogKey, user?.kind, authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) => readInstalledSkillCatalog(signal),
    enabled: enabled && !!user,
    ...refresh,
    retry: false
  });
}
