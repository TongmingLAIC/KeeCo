import type {
  ProjectRecoveryReview,
  ProjectRecoveryFile,
  ProjectRecoveryResolve
} from '@keeco/contracts';
import type {
  ProjectGitOperationAction,
  ProjectGitOperationReview,
  ProjectGitOperationResult,
  ProjectGitCommit,
  ProjectGitCommitReview,
  ProjectGitCommitResult
} from '@keeco/contracts';
import type {
  ProjectCatalogView,
  ProjectFileDirectory,
  ProjectFilePathIndex,
  ProjectFileView,
  ProjectFileRead,
  ProjectMaterialView,
  ProjectView,
  ProjectWorkspaceResolution,
  ProjectWorkspaceStateView
} from '@keeco/contracts';
import type {
  ProjectGitChange,
  ProjectGitConflictReview,
  ProjectGitConflictResolve,
  ProjectGitIndexReview,
  ProjectGitIndexUpdate
} from '@keeco/contracts';
import { apiGet, apiCommand, apiResponse, apiErrorFromResponse } from '@keeco/shared/api';
export const getProjectEnvironment = (id: string, root: string, signal: AbortSignal) =>
  apiGet<import('@keeco/contracts').ProjectEnvironmentReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/environment`,
    { query: root ? { root } : {}, signal }
  );
export const getProjectEnvironmentCache = (id: string, signal: AbortSignal) =>
  apiGet<import('@keeco/contracts').ProjectEnvironmentCache>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/environment/cache`,
    { signal }
  );
export const prepareProjectEnvironment = (
  id: string,
  body: { root?: string; expectedDigest: string; commandKey: string }
) =>
  apiCommand<import('@keeco/contracts').ProjectEnvironmentRecord>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/environment/prepare`,
    body
  );
export const cancelProjectEnvironment = (id: string, recordId: string) =>
  apiCommand<{ requested: boolean }>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/environment/cancel`,
    { id: recordId }
  );
export const clearProjectEnvironmentCache = (id: string) =>
  apiCommand<import('@keeco/contracts').ProjectEnvironmentCache>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/environment/clear`,
    {}
  );
import type { FileEntry } from '@keeco/shared/api/types/files';
export const listProjects = () => apiGet<ProjectCatalogView>('/api/v1/projects');
export const getProject = (id: string) =>
  apiGet<{ project: ProjectView }>('/api/v1/projects/' + encodeURIComponent(id));
export const createProject = (body: {
  name: string;
  description: string;
  commandKey: string;
  appearance?: ProjectView['appearance'];
}) => apiCommand<{ project: ProjectView }>('/api/v1/projects', body);
export interface LocalFolderSelection {
  token: string;
  path: string;
  name: string;
}
export const chooseProjectFolder = () =>
  apiCommand<{ selection: LocalFolderSelection | null }>(
    '/api/v1/projects/local-folder/choose',
    {}
  );
export const chooseProjectAuxiliaryFolder = () =>
  apiCommand<{ selection: LocalFolderSelection | null }>('/api/v1/projects/local-folder/choose', {
    purpose: 'auxiliary'
  });
type NewAuxiliaryFolder = { selectionToken: string; access: 'read' | 'write' };
export const createFolderProject = (body: {
  name: string;
  description: string;
  commandKey: string;
  selectionToken: string;
  auxiliaryFolders?: NewAuxiliaryFolder[];
  appearance?: ProjectView['appearance'];
}) => apiCommand<{ project: ProjectView }>('/api/v1/projects/local-folder/create', body);
/** Default workspace preview (feat/project-default-workspace): ladder choice + slug. */
export const resolveDefaultWorkspace = async (name: string) => {
  // The host wraps the preview as { workspace }; unwrap here so callers read
  // root/source/freeBytes directly (previously they read undefined fields).
  const { workspace } = await apiCommand<{
    workspace: ProjectWorkspaceResolution & { folderName: string };
  }>('/api/v1/projects/workspace/resolve', { name });
  return workspace;
};
export const createWorkspaceProject = (body: {
  name: string;
  description: string;
  commandKey: string;
  folderName: string;
  appearance?: ProjectView['appearance'];
}) => apiCommand<{ project: ProjectView }>('/api/v1/projects/workspace/create', body);
/** Empty-state guide: bind a fresh default workspace to an unbound project. */
export const createProjectWorkspace = (project: ProjectView) =>
  apiCommand<{ project: ProjectView }>(
    `/api/v1/projects/${encodeURIComponent(project.id)}/workspace/create`,
    { expectedRevision: project.revision }
  );
export const updateProjectFolder = (project: ProjectView, selectionToken: string | null) =>
  apiCommand<{ project: ProjectView }>(
    `/api/v1/projects/${encodeURIComponent(project.id)}/local-folder`,
    { expectedRevision: project.revision, selectionToken }
  );
export const updateProjectAuxiliaryFolders = (
  project: ProjectView,
  auxiliaryFolders: Array<NewAuxiliaryFolder | { id: string; access: 'read' | 'write' }>
) =>
  apiCommand<{ project: ProjectView }>(
    `/api/v1/projects/${encodeURIComponent(project.id)}/auxiliary-folders`,
    { expectedRevision: project.revision, auxiliaryFolders }
  );
export const updateProject = (
  project: ProjectView,
  changes: Partial<Pick<ProjectView, 'name' | 'description' | 'lifecycle' | 'appearance'>>
) =>
  apiCommand<{ project: ProjectView }>(
    '/api/v1/projects/' + encodeURIComponent(project.id) + '/update',
    {
      expectedRevision: project.revision,
      name: project.name,
      description: project.description,
      lifecycle: project.lifecycle,
      ...changes
    }
  );
export const listProjectSessions = (id: string) =>
  apiGet<{
    sessions: {
      scheduledTask?: boolean;
      externalAgent?: import('@keeco/contracts').NativeAgentSource;
      id: string;
      title: string;
      lifecycle: string;
      revision: number;
      updatedAt: string;
    }[];
  }>('/api/v1/projects/' + encodeURIComponent(id) + '/sessions');
export interface ProjectDeletePreviewView {
  sessions: number;
  attachments: number;
  workspaceFolder: string | null;
}
export interface ProjectDeletionReceipt {
  removed: boolean;
  workspaceDirectory: { path: string; removed: boolean; error?: string } | null;
}
export const getProjectDeletePreview = (id: string) =>
  apiGet<ProjectDeletePreviewView>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/delete-preview'
  );
export const deleteProject = (id: string, expectedRevision: number) =>
  apiCommand<ProjectDeletionReceipt>('/api/v1/projects/' + encodeURIComponent(id) + '/delete', {
    expectedRevision
  });
/** Version-pinned materials explicitly added to an owned project. */
export const listProjectMaterials = (id: string, signal?: AbortSignal) =>
  apiGet<{ materials: ProjectMaterialView[] }>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/materials',
    { signal }
  );
export const addProjectMaterial = (id: string, documentId: string, commandKey: string) =>
  apiCommand<{ material: ProjectMaterialView }>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/materials',
    { documentId, commandKey }
  );
export const removeProjectMaterial = (id: string, materialId: string) =>
  apiCommand(
    '/api/v1/projects/' +
      encodeURIComponent(id) +
      '/materials/' +
      encodeURIComponent(materialId) +
      '/remove'
  );
/** Document candidates for the material picker come from the real file workspace. */
export const listDocumentFiles = (query: string, signal: AbortSignal) =>
  apiGet<{ data: FileEntry[] }>('/api/v1/files', {
    query: { type: 'document', query: query || undefined },
    signal
  });
export const assignSessionProject = (
  id: string,
  projectId: string | null,
  expectedRevision: number
) =>
  apiCommand('/api/v1/sessions/' + encodeURIComponent(id) + '/project', {
    projectId,
    expectedRevision
  });
export const projectHref = (id: string) => '/session?project=' + encodeURIComponent(id);
export const projectManagementHref = (id: string) => '/projects?project=' + encodeURIComponent(id);
export const announceProjectsChanged = () =>
  window.dispatchEvent(new Event('keeco-projects-changed'));
/** Project file workspace (Phase 3): one-level listings and paginated reads. */
export const listProjectFiles = (
  id: string,
  prefix?: string,
  cursor?: string,
  signal?: AbortSignal
) =>
  apiGet<ProjectFileDirectory>('/api/v1/projects/' + encodeURIComponent(id) + '/files', {
    signal,
    query: { prefix: prefix || undefined, page: '1', cursor }
  });
export const listProjectFilePaths = (id: string, signal: AbortSignal) =>
  apiGet<ProjectFilePathIndex>(`/api/v1/projects/${encodeURIComponent(id)}/files/paths`, {
    signal
  });
export const readProjectFile = (
  id: string,
  path: string,
  offset = 0,
  expectedVersion?: number,
  signal?: AbortSignal
) =>
  apiGet<ProjectFileRead>('/api/v1/projects/' + encodeURIComponent(id) + '/files/entry', {
    signal,
    query: { path, offset, expectedVersion: expectedVersion }
  });
export async function readProjectFileBlob(
  id: string,
  path: string,
  expectedVersion: number,
  signal: AbortSignal,
  expectedDigest?: string,
  sessionId?: string
) {
  const response = await apiResponse(`/api/v1/projects/${encodeURIComponent(id)}/files/content`, {
    query: { path, expectedVersion, expectedDigest, sessionId },
    signal
  });
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response.blob();
}
export const writeProjectFile = (
  id: string,
  path: string,
  content: string,
  expectedVersion: number
) =>
  apiCommand<{ file: ProjectFileView }>(`/api/v1/projects/${encodeURIComponent(id)}/files/write`, {
    path,
    content,
    expectedVersion
  });
export const removeProjectFile = (id: string, path: string, expectedVersion: number) =>
  apiCommand<{ file: ProjectFileView }>(`/api/v1/projects/${encodeURIComponent(id)}/files/remove`, {
    path,
    expectedVersion
  });
/** Execution workspace panel: recorded state, live diff, history readback. */
export type ProjectWorkspaceStatus = {
  localFolder?: boolean;
  branch: string | null;
  dirtyFiles: number;
  entries: string[];
  changes?: ProjectGitChange[];
  entriesTruncated: boolean;
  exitCode: number | null;
};
export const getProjectWorkspace = (id: string, signal?: AbortSignal) =>
  apiGet<{ state: ProjectWorkspaceStateView | null; status: ProjectWorkspaceStatus }>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/workspace',
    { signal }
  );
export const getProjectGitConflict = (id: string, path: string) =>
  apiGet<ProjectGitConflictReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/conflict`,
    { query: { path } }
  );
export const resolveProjectGitConflict = (id: string, input: ProjectGitConflictResolve) =>
  apiCommand<{ path: string; deleted: boolean }>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/conflict`,
    input
  );
export const getProjectGitIndex = (id: string) =>
  apiGet<ProjectGitIndexReview>(`/api/v1/projects/${encodeURIComponent(id)}/workspace/index`);
export const updateProjectGitIndex = (id: string, input: ProjectGitIndexUpdate) =>
  apiCommand<{ action: 'stage' | 'unstage'; paths: string[] }>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/index`,
    input
  );
export const getProjectWorkspaceDiff = (id: string, path?: string, staged = false) =>
  apiGet<{ exitCode: number | null; patch: string; truncated: boolean; totalBytes: number }>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/workspace/diff',
    { query: { path: path || undefined, staged } }
  );
export const getProjectWorkspaceLog = (id: string, limit = 20) =>
  apiGet<{ exitCode: number | null; entries: string[] }>(
    '/api/v1/projects/' + encodeURIComponent(id) + '/workspace/log',
    { query: { limit } }
  );

export const observeProjectFileNode = (id: string, path: string, signal?: AbortSignal) =>
  apiGet<import('@keeco/contracts').ProjectFileNodeObservation>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/node`,
    { query: { path }, ...(signal ? { signal } : {}) }
  );
export const createProjectDirectory = (id: string, path: string) =>
  apiCommand<import('@keeco/contracts').ProjectFileNodeObservation>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/directories`,
    { path }
  );
export const moveProjectFileNode = (
  id: string,
  path: string,
  destination: string,
  expectedRevision: string
) =>
  apiCommand<import('@keeco/contracts').ProjectFileMoveResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/move`,
    { path, destination, expectedRevision }
  );
export const copyProjectFileNode = (
  id: string,
  path: string,
  destination: string,
  expectedRevision: string
) =>
  apiCommand<import('@keeco/contracts').ProjectFileCopyResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/copy`,
    { path, destination, expectedRevision }
  );
export const copyProjectFileToProject = (
  id: string,
  path: string,
  targetProjectId: string,
  destination: string,
  expectedRevision: string
) =>
  apiCommand<import('@keeco/contracts').ProjectFileCopyResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/copy-to-project`,
    { path, targetProjectId, destination, expectedRevision }
  );
export const removeProjectFileNode = (id: string, path: string, expectedRevision: string) =>
  apiCommand(`/api/v1/projects/${encodeURIComponent(id)}/files/remove-node`, {
    path,
    expectedRevision
  });

export const getProjectCommitPreview = (id: string) =>
  apiGet<ProjectGitCommitReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/commit-preview`
  );
export const commitProjectStaged = (id: string, input: ProjectGitCommit) =>
  apiCommand<ProjectGitCommitResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/commit-staged`,
    input
  );

export const getProjectBranches = (id: string) =>
  apiGet<import('@keeco/contracts').ProjectGitBranchesReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/branches`
  );
export const changeProjectBranch = (
  id: string,
  input: import('@keeco/contracts').ProjectGitBranchChange
) =>
  apiCommand<import('@keeco/contracts').ProjectGitBranchResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/branches`,
    input
  );

/** A change hint only; consumers still read versioned, authorized file/Git APIs. */
export const observeProjectFiles = (id: string, signal: AbortSignal) =>
  apiGet<{ state: 'starting' | 'watching' | 'unavailable' | 'periodic'; revision: string | null }>(
    `/api/v1/projects/${encodeURIComponent(id)}/files/changes`,
    { signal }
  );

export const getProjectGitOperation = (id: string) =>
  apiGet<ProjectGitOperationReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/operation`
  );
export const actProjectGitOperation = (id: string, input: ProjectGitOperationAction) =>
  apiCommand<ProjectGitOperationResult>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/operation`,
    input
  );

export const getProjectRecovery = (id: string, signal?: AbortSignal) =>
  apiGet<ProjectRecoveryReview>(`/api/v1/projects/${encodeURIComponent(id)}/workspace/recovery`, {
    signal
  });
export const getProjectRecoveryFile = (id: string, path: string) =>
  apiGet<ProjectRecoveryFile>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/recovery/entry`,
    { query: { path } }
  );
export const resolveProjectRecovery = (id: string, input: ProjectRecoveryResolve) =>
  apiCommand<ProjectRecoveryReview>(
    `/api/v1/projects/${encodeURIComponent(id)}/workspace/recovery/resolve`,
    input
  );
