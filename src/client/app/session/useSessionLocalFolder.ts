import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LocalFolderSelection } from '@keeco/plugins/projects/client/projectApi';
import { apiCommand, apiGet } from '../../shared/api/client';

type Folder = { id: string; path: string };

export function useSessionLocalFolder(
  ownerId: string | undefined,
  sessionId: string | undefined,
  enabled: boolean
) {
  const client = useQueryClient();
  const availability = useQuery({
    queryKey: ['session-folder-picker', ownerId],
    queryFn: () => apiGet<{ available: boolean }>('/api/v1/session-folders'),
    enabled,
    retry: false
  });
  const available = enabled && availability.data?.available === true;
  const folderKey = (id?: string) => ['session-local-folder', ownerId, id];
  const binding = useQuery({
    queryKey: folderKey(sessionId),
    queryFn: () => apiGet<{ folder: Folder | null }>(`/api/v1/sessions/${sessionId}/coding-folder`),
    enabled: available && !!sessionId,
    retry: false
  });
  return {
    folder: available ? binding.data?.folder : undefined,
    canChoose: available && (!sessionId || binding.data?.folder === null),
    error: enabled ? (availability.error ?? (available ? binding.error : null)) : null,
    choose: () =>
      apiCommand<{ selection: LocalFolderSelection | null }>('/api/v1/session-folders/choose', {}),
    async bind(target: string, selectionToken: string) {
      const result = await apiCommand<{ folder: Folder }>(
        `/api/v1/sessions/${target}/coding-folder`,
        {
          selectionToken
        }
      );
      client.setQueryData(folderKey(target), result);
    }
  };
}
