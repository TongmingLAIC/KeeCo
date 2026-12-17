import { useInstalledSkillCatalog } from '../../shared/api/installedSkillCatalog';
import { useInterfaceLanguage } from '../../shared/interfaceCopy';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { authSubjectId } from '../../shared/auth/subject';
import { useAuth } from '../../shared/auth';
import { sessionSkillCatalog, loadInstalledSessionAgents } from './sessionSkillCatalog';

export function useSessionSkills(enabled: boolean) {
  const language = useInterfaceLanguage();
  const query = useInstalledSkillCatalog(enabled);
  const catalog = useMemo(
    () => query.data && sessionSkillCatalog(query.data, language),
    [query.data, language]
  );
  return {
    ...query,
    data: catalog?.skills,
    unavailable: catalog?.unavailable,
    refetch: async () => {
      const result = await query.refetch();
      return { ...result, data: result.data && sessionSkillCatalog(result.data, language) };
    }
  };
}

export function useInstalledSessionAgents(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['session-installed-agents', authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) => loadInstalledSessionAgents(signal),
    enabled,
    retry: false
  });
}
