import { useInstalledSkillCatalog } from '@keeco/shared/api/installedSkillCatalog';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useMemo } from 'react';
import { sessionSkillCatalog } from './sessionSkillCatalog';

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
