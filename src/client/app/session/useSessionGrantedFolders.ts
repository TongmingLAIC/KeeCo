import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiCommand, apiGet, apiRemove } from '../../shared/api/client';

export type GrantedFolder = { id: string; path: string; access: 'read' | 'write' };
type Folders = { folders: GrantedFolder[] };

/** Folders the owner granted to a session besides its own folder. */
export function useSessionGrantedFolders(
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
  const available = enabled && !!sessionId && availability.data?.available === true;
  const key = ['session-granted-folders', ownerId, sessionId];
  const folders = useQuery({
    queryKey: key,
    queryFn: () => apiGet<Folders>(`/api/v1/sessions/${sessionId}/granted-folders`),
    enabled: available,
    retry: false
  });
  const path = `/api/v1/sessions/${sessionId}/granted-folders`;
  return {
    available,
    folders: available ? (folders.data?.folders ?? []) : [],
    error: available ? folders.error : null,
    /** Opens the native chooser; resolves false when the owner closed it. */
    async grant(access: GrantedFolder['access']) {
      const { selection } = await apiCommand<{ selection: { token: string } | null }>(
        '/api/v1/session-folders/choose',
        {}
      );
      if (!selection) return false;
      client.setQueryData(
        key,
        await apiCommand<Folders>(path, { selectionToken: selection.token, access })
      );
      return true;
    },
    async revoke(folderId: string) {
      client.setQueryData(key, await apiRemove<Folders>(`${path}/${folderId}/delete`));
    }
  };
}
