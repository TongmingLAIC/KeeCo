import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiQuery } from '@keeco/shared/api';
import { LOCAL_TEMPLATES_CHANGED } from '@keeco/shared/host/localResourceEvents';
import { installedSkillCatalogKey, queryKeys } from '@keeco/shared/hooks/queryKeys';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';

type Kind = 'templates' | 'plugins' | 'skills' | 'agents';
const queries = {
  plugins: [['plugin-installations'], ['creator-works-plugins']],
  skills: [queryKeys.selfSkills.skills, installedSkillCatalogKey, ['authored-skill-registry']],
  agents: [['authored-agent-directory']]
} as const;

export function useLocalResourceSync(ownerId: string | undefined) {
  const client = useQueryClient();
  useEffect(() => {
    if (!ownerId || !hostCapability('resourceChangeFeed')) return;
    let previous: Partial<Record<Kind, number>> | undefined;
    return pollWhileVisible(
      async (signal) => {
        try {
          const { versions } = await apiQuery<{ versions: Partial<Record<Kind, number>> }>(
            '/api/v1/local-resource-files/versions',
            { signal }
          );
          if (signal.aborted) return;
          if (previous) {
            if (previous.templates !== versions.templates)
              window.dispatchEvent(new Event(LOCAL_TEMPLATES_CHANGED));
            for (const kind of ['plugins', 'skills', 'agents'] as const)
              if (previous[kind] !== versions[kind])
                for (const queryKey of queries[kind]) void client.invalidateQueries({ queryKey });
          }
          previous = versions;
        } catch {
          // The local host may be restarting while the desktop window stays open.
        }
      },
      2500,
      true
    );
  }, [client, ownerId]);
}
