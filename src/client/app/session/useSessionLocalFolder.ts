import { useQuery } from '@tanstack/react-query';
import { sessionProjects } from '../plugins/sessionProjects';
import { apiGet } from '../../shared/api/client';
import { useSharedSessionLayout } from './SessionLayoutContext';

type Folder = { id: string; path: string };

export function useSessionLocalFolder(
  ownerId: string | undefined,
  sessionId: string | undefined,
  projectId: string | null,
  enabled: boolean
) {
  const availability = useQuery({
    queryKey: ['session-folder-picker', ownerId],
    queryFn: () => apiGet<{ available: boolean }>('/api/v1/session-folders'),
    enabled,
    retry: false
  });
  const available = enabled && availability.data?.available === true;
  const binding = useQuery({
    queryKey: ['session-local-folder', ownerId, sessionId],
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
    error: enabled
      ? (availability.error ??
        (available ? binding.error : null) ??
        (activeProjectId && !listed ? detail.error : null))
      : null
  };
}
