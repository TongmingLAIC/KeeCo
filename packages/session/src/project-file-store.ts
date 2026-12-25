import type { ProjectTreeDirectory } from './project-file-tree.js';
import type {
  ProjectFileDirectory,
  ProjectFileRead,
  ProjectFileLineRange,
  ProjectFileView,
  ProjectFileChange,
  ProjectFileSearchHit,
  ProjectFileNodeObservation,
  ProjectFileMoveResult,
  ProjectFileCopyResult,
  projectFileWriteSchema,
  projectFileEditSchema,
  projectFileRemoveSchema,
  projectFileMoveSchema,
  projectFileNodeRemoveSchema
} from '@keeco/contracts';
import type { ProjectActor } from './project-store.js';
import type { ProjectTreeTransfer } from './project-tree-transfer.js';

export { listProjectFilePaths } from './project-file-paths.js';
export { ProjectEffectUnconfirmedError, ProjectError } from './project-errors.js';
export { lineChangeStat } from './project-line-changes.js';
export type FileWrite = ReturnType<typeof projectFileWriteSchema.parse>;
export type FileEdit = ReturnType<typeof projectFileEditSchema.parse>;
export type FileRemove = ReturnType<typeof projectFileRemoveSchema.parse>;
export type FileSearch = { query: string; prefix?: string; limit?: number };
type TreeMove = ReturnType<typeof projectFileMoveSchema.parse>;
type TreeMutation = ReturnType<typeof projectFileNodeRemoveSchema.parse>;

export type SessionProjectFileTarget =
  | { projectId: string; lifecycle: 'active' | 'archived' }
  | { unavailable: 'projects_unavailable' }
  | null;

/** The actor owns the project. File versions guard content; subtree revisions guard tree mutations. */
export interface ProjectFileStore {
  readSessionImage?(
    actor: ProjectActor,
    projectId: string,
    path: string
  ): Promise<Uint8Array | null>;
  /** Version-pinned bytes for the shared viewer; storage and authorization stay with the owner. */
  readBytes?(
    actor: ProjectActor,
    projectId: string,
    path: string,
    expectedVersion: number
  ): Promise<{ file: ProjectFileView; bytes: Uint8Array }>;
  list(
    actor: ProjectActor,
    projectId: string,
    prefix?: string,
    page?: { after?: string | undefined }
  ): Promise<ProjectFileDirectory>;
  read(
    actor: ProjectActor,
    projectId: string,
    path: string,
    offset?: number,
    expectedVersion?: number,
    lines?: ProjectFileLineRange
  ): Promise<ProjectFileRead>;
  search(
    actor: ProjectActor,
    projectId: string,
    input: FileSearch
  ): Promise<{ hits: ProjectFileSearchHit[]; scannedFiles: number; truncated: boolean }>;
  /** Each mutation reports the lines it added and removed when its two texts were compared. */
  write(actor: ProjectActor, projectId: string, input: FileWrite): Promise<ProjectFileChange>;
  edit(
    actor: ProjectActor,
    projectId: string,
    input: FileEdit
  ): Promise<{ file: ProjectFileChange; replacements: number }>;
  remove(actor: ProjectActor, projectId: string, input: FileRemove): Promise<ProjectFileChange>;
  observeNode(
    actor: ProjectActor,
    projectId: string,
    path: string
  ): Promise<ProjectFileNodeObservation>;
  createDirectory(
    actor: ProjectActor,
    projectId: string,
    input: { path: string }
  ): Promise<ProjectFileNodeObservation>;
  move(actor: ProjectActor, projectId: string, input: TreeMove): Promise<ProjectFileMoveResult>;
  copy(actor: ProjectActor, projectId: string, input: TreeMove): Promise<ProjectFileCopyResult>;
  removeNode(
    actor: ProjectActor,
    projectId: string,
    input: TreeMutation
  ): Promise<Pick<ProjectFileNodeObservation, 'path' | 'kind'>>;
  exportTree(
    actor: ProjectActor,
    projectId: string,
    input: TreeMutation
  ): Promise<ProjectTreeTransfer>;
  importTree(
    actor: ProjectActor,
    projectId: string,
    snapshot: ProjectTreeTransfer,
    destination: string
  ): Promise<ProjectFileCopyResult>;
}

/** Server execution workspaces materialize bytes and sync them back with parent revision guards. */
export interface ProjectWorkspaceFileStore extends Pick<ProjectFileStore, 'read'> {
  snapshotForWorkspace(
    actor: ProjectActor,
    projectId: string
  ): Promise<{
    directories: ProjectTreeDirectory[];
    files: { path: string; version: number; content: Buffer }[];
  }>;
  aliveVersions(actor: ProjectActor, projectId: string): Promise<Map<string, number>>;
  store(
    actor: ProjectActor,
    projectId: string,
    input: {
      path: string;
      content: Buffer;
      expectedVersion: number;
      workspaceParents?: ProjectTreeDirectory[];
    }
  ): Promise<ProjectFileView>;
  remove(
    actor: ProjectActor,
    projectId: string,
    input: FileRemove & { workspaceParents?: ProjectTreeDirectory[] }
  ): Promise<ProjectFileView>;
  syncWorkspaceDirectory(
    actor: ProjectActor,
    projectId: string,
    input: {
      path: string;
      expected: ProjectTreeDirectory | null;
      parents: ProjectTreeDirectory[];
      remove?: boolean;
    }
  ): Promise<ProjectTreeDirectory | null>;
}
