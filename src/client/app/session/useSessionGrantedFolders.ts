import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiCommand, apiGet, apiRemove } from '../../shared/api/client';

export type GrantedFolder = { id: string; path: string; access: 'read' | 'write' };
export type FolderGrantSelection = { token: string; path: string };
type Folders = { folders: GrantedFolder[] };

/** Folders the owner granted to a session besides its own folder. */
export function useSessionGrantedFolders(
  ownerId: string | undefined,
  sessionId: string | undefined,
  enabled: boolean
) {
  const client = useQueryClient();
  const active = enabled && !!ownerId && !!sessionId;
  const availability = useQuery({
    queryKey: ['session-folder-picker', ownerId],
    queryFn: () => apiGet<{ available: boolean }>('/api/v1/session-folders'),
    enabled: active,
    retry: false
  });
  const available = active && availability.data?.available === true;
  const key = ['session-granted-folders', ownerId, sessionId];
  const folders = useQuery({
    queryKey: key,
    queryFn: () => apiGet<Folders>(`/api/v1/sessions/${sessionId}/granted-folders`),
    enabled: available,
    retry: false
  });
  const path = `/api/v1/sessions/${sessionId}/granted-folders`;
  const read = availability.error ? availability : folders;
  const error = active && (available || availability.error) ? read.error : null;
  async function update(request: Promise<Folders>) {
    try {
      const next = await request;
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, next);
    } catch (cause) {
      void client.invalidateQueries({ queryKey: key });
      throw cause;
    }
  }
  const revoke = useMutation({
    mutationKey: ['revoke-session-folder', ownerId, sessionId],
    mutationFn: (folderId: string) => update(apiRemove<Folders>(`${path}/${folderId}/delete`))
  });
  return {
    available,
    folders: available && !error ? (folders.data?.folders ?? []) : [],
    error,
    retry: read.refetch,
    loading: read.isFetching,
    revoking: revoke.isPending ? revoke.variables : undefined,
    revoke: revoke.mutateAsync,
    choose: () =>
      apiCommand<{ selection: FolderGrantSelection | null }>('/api/v1/session-folders/choose', {}),
    grant: (selectionToken: string, access: GrantedFolder['access']) =>
      update(apiCommand<Folders>(path, { selectionToken, access }))
  };
}
