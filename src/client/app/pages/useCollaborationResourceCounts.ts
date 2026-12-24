import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiQuery } from '@keeco/shared/api';
import { subscribeCollaborationEvents } from '@keeco/shared/pluginUI/sessionCollaborationEvents';

export function useCollaborationResourceCounts(collaborationId?: string, enabled = true) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!collaborationId || !enabled) return;
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ['collaboration-resource-counts', collaborationId] });
    };
    return subscribeCollaborationEvents?.(
      collaborationId,
      (event) => {
        if (event.type === 'collaboration.resource.updated') refresh();
      },
      refresh
    );
  }, [collaborationId, enabled, qc]);
  return useQuery({
    queryKey: ['collaboration-resource-counts', collaborationId],
    enabled: Boolean(collaborationId) && enabled,
    queryFn: async () => {
      const count = async (kind: string) =>
        (
          await apiQuery<{ total: number }>('/api/self/v1/collaboration-resources', {
            query: { collaborationId, kind, limit: 1 }
          })
        ).total;
      const [artifacts, materials] = await Promise.all([count('artifact'), count('material')]);
      return { artifacts, materials };
    },
    staleTime: 30_000
  });
}
