import type { ProjectActor } from '@keeco/session';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from '@keeco/session/portable';
import type { projectCreateSchema, WorkspaceRootSource } from '@keeco/contracts';
import type { LocalPathQuery } from '../desktop/path-query.js';
import type { z } from 'zod';
export type Folder = {
  path: string;
  device: string;
  inode: string;
  workspaceSource?: WorkspaceRootSource;
};
export type SelectedAuxiliary = { selectionToken: string; access: 'read' | 'write' };
export type SavedAuxiliary = { id: string; access: 'read' | 'write' };
export type LocalCloneDirectoryReceipt = { parent: Folder; folder: Folder; gitIdentity: string };

export interface LocalProjectFolders {
  attachApplicationGuard(application: ProjectApplicationGuard): void;
  withApplicationPermission<T>(
    actor: ProjectActor,
    permission: ProjectApplicationPermission,
    task: () => Promise<T>
  ): Promise<T>;
  assertApplicationPermission(
    actor: ProjectActor,
    permission: ProjectApplicationPermission
  ): Promise<void>;
  choose(
    actor: ProjectActor,
    purpose?: 'project' | 'session' | 'auxiliary'
  ): Promise<{
    token: string;
    path: string;
    name: string;
  } | null>;
  create(
    actor: ProjectActor,
    input: z.infer<typeof projectCreateSchema>,
    token: string,
    auxiliary?: SelectedAuxiliary[]
  ): Promise<import('@keeco/contracts').ProjectView>;
  enableDefaultWorkspaces(actor: ProjectActor): Promise<number>;
  resolveDefaultWorkspace(
    actor: ProjectActor,
    projectName: string
  ): Promise<{
    root: string;
    source: WorkspaceRootSource;
    freeBytes?: number;
    thresholdBytes: number;
    folderName: string;
  }>;
  createWithDefaultWorkspace(
    actor: ProjectActor,
    input: z.infer<typeof projectCreateSchema>,
    folderName: string
  ): Promise<import('@keeco/contracts').ProjectView>;
  createWorkspaceForProject(
    actor: ProjectActor,
    id: string,
    expectedRevision: number
  ): Promise<import('@keeco/contracts').ProjectView>;
  update(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    token: string | null
  ): Promise<import('@keeco/contracts').ProjectView>;
  updateAuxiliaryFolders(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    choices: (SelectedAuxiliary | SavedAuxiliary)[]
  ): Promise<import('@keeco/contracts').ProjectView>;
  projectDirectories(
    actor: ProjectActor,
    id: string,
    revision: number
  ): Promise<
    {
      id: string;
      path: string;
      access: 'read' | 'write';
    }[]
  >;
  prepareChild(
    actor: ProjectActor,
    token: string,
    name: string
  ): Promise<{
    path: string;
    create: () => Promise<{
      path: string;
      validate: () => Promise<void>;
      receipt: () => Promise<LocalCloneDirectoryReceipt>;
      bind: (
        input: z.infer<typeof projectCreateSchema>
      ) => Promise<import('@keeco/contracts').ProjectView>;
    }>;
  }>;
  recoverClone(
    actor: ProjectActor,
    receipt: LocalCloneDirectoryReceipt
  ): Promise<{
    folder: Folder;
    validate: () => Promise<void>;
  }>;
  sessionFolder(
    actor: ProjectActor,
    sessionId: string
  ): Promise<{
    id: string;
    path: string;
  } | null>;
  canSearchPaths(actor: ProjectActor, sessionId: string): Promise<boolean>;
  searchPaths(
    actor: ProjectActor,
    sessionId: string,
    query: LocalPathQuery,
    signal?: AbortSignal
  ): Promise<{
    matches: {
      path: string;
      kind: 'file' | 'directory';
    }[];
    partial: boolean;
    scope: string;
  }>;
  grantedFolders(
    actor: ProjectActor,
    sessionId: string
  ): Promise<
    {
      id: string;
      path: string;
      access: 'read' | 'write';
    }[]
  >;
  grantFolder(
    actor: ProjectActor,
    sessionId: string,
    token: string,
    access: 'read' | 'write'
  ): Promise<
    {
      id: string;
      path: string;
      access: 'read' | 'write';
    }[]
  >;
  revokeFolder(
    actor: ProjectActor,
    sessionId: string,
    id: string
  ): Promise<
    {
      id: string;
      path: string;
      access: 'read' | 'write';
    }[]
  >;
  sessionDirectories(
    actor: ProjectActor,
    sessionId: string
  ): Promise<
    {
      path: string;
      access: 'read' | 'write';
    }[]
  >;
  bindSession(
    actor: ProjectActor,
    sessionId: string,
    token: string
  ): Promise<{
    id: string;
    path: string;
  } | null>;
  withFolderPermission<T>(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission,
    task: () => Promise<T>
  ): Promise<T>;
  has(actor: ProjectActor, id: string): Promise<boolean>;
  projectFileRoot(
    actor: ProjectActor,
    ownerId: string,
    path: string,
    projectId?: string
  ): Promise<{
    auxiliaryId?: string;
    projectId: string;
    root: string;
    device: string;
    inode: string;
    folderRevision: number;
  } | null>;
  access(
    actor: ProjectActor,
    id: string,
    permission?: ProjectApplicationPermission
  ): Promise<{
    path: string;
    revision: number;
    validate: () => Promise<void>;
  }>;
  ownerId(actor: ProjectActor, id: string): Promise<string>;
  withGit<T>(
    actor: ProjectActor,
    id: string,
    work: (port: import('@keeco/session').ProjectGitIndexPort) => Promise<T>,
    signal?: AbortSignal,
    permission?: ProjectApplicationPermission
  ): Promise<T>;
  ignoredPaths(actor: ProjectActor, id: string, signal?: AbortSignal): Promise<Set<string>>;
  isUntracked(
    actor: ProjectActor,
    id: string,
    path: string,
    signal?: AbortSignal
  ): Promise<boolean>;
  status(
    actor: ProjectActor,
    id: string,
    signal?: AbortSignal
  ): Promise<{
    state: null;
    status: {
      localFolder: boolean;
      branch: string | null;
      dirtyFiles: number;
      changes: import('@keeco/contracts').ProjectGitChange[];
      entries: string[];
      entriesTruncated: boolean;
      exitCode: number;
    };
  }>;
  diff(
    actor: ProjectActor,
    id: string,
    path?: string,
    staged?: boolean,
    signal?: AbortSignal
  ): Promise<{
    exitCode: number;
    patch: string;
    truncated: boolean;
    totalBytes: number;
  }>;
  log(
    actor: ProjectActor,
    id: string,
    limit: number,
    path?: string,
    signal?: AbortSignal
  ): Promise<{
    exitCode: number;
    entries: string[];
  }>;
  gitMetadata(
    root: string,
    readSubmoduleIndex?: boolean
  ): Promise<{
    gitDir: string;
    commonDir: string;
    identity: string;
  } | null>;
}
declare module '@keeco/cordis' {
  interface Context {
    localProjectFolders: LocalProjectFolders;
  }
}
