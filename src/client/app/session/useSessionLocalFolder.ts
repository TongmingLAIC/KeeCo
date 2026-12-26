import { useQuery, useQueryClient } from '@tanstack/react-query';
import { sessionProjects, type LocalFolderSelection } from '../plugins/sessionProjects';
import { apiCommand, apiGet } from '../../shared/api/client';
import { useSharedSessionLayout } from './SessionLayoutContext';

type Folder = { id: string; path: string };

export function useSessionLocalFolder(
  ownerId: string | undefined,
  sessionId: string | undefined,
  projectId: string | null,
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
  const catalog = useSharedSessionLayout()?.recentHistory?.home?.catalog;
  // A session binding takes precedence over both the project root and its auxiliary folders.
  const activeProjectId =
    available && (!sessionId || (!binding.error && binding.data?.folder === null))
      ? projectId
      : null;
  const listed = activeProjectId
    ? catalog?.projects.find((project) => project.id === activeProjectId)
    : undefined;
  const getProject = sessionProjects?.getProject;
  const detail = useQuery({
    queryKey: ['session-folder-project', ownerId, activeProjectId, catalog?.revision],
    queryFn: getProject ? () => getProject(activeProjectId!) : undefined,
    enabled: !!sessionProjects && !!activeProjectId && !listed && !catalog?.loading,
    retry: false
  });
  const project = listed ?? (detail.error ? undefined : detail.data?.project);
  const projectFolder = project?.lifecycle === 'active' ? project.localFolder : undefined;
  return {
    folder: available && !binding.error ? (binding.data?.folder ?? projectFolder) : undefined,
    auxiliaryFolders: projectFolder ? (project?.auxiliaryFolders ?? []) : [],
    canChoose: available && (!sessionId || binding.data?.folder === null),
    error: enabled
      ? (availability.error ??
        (available ? binding.error : null) ??
        (activeProjectId && !listed ? detail.error : null))
      : null,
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
