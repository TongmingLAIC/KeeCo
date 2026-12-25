import type { ProjectApplicationPermission } from '@keeco/session/portable';
import type { ProjectActor, ProjectFileStore, FileWrite } from '@keeco/session';
import type { ProjectFileRead, ProjectFileView, ProjectFileChange } from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { LocalProjectFolders } from './folders.js';
import type { LocalWriteDispatch } from './write-stage.js';
import type { FileDefinitionQuery, FileEditArguments } from './files.js';
export type CodeSnapshot = {
  version: 'code-tree-v2';
  folderRevision?: number;
  digest: string;
  directories: string[];
  files: { path: string; digest: string; version: number; mode: number; bytes: Buffer }[];
  excluded: string[];
};

export interface LocalCodeFiles extends ProjectFileStore {
  readonly db: SqliteDatabase;
  readonly folders: LocalProjectFolders;
  validateAccess(
    actor: ProjectActor,
    id: string,
    permission?: ProjectApplicationPermission
  ): Promise<void>;
  currentFolderRevision(
    actor: ProjectActor,
    id: string,
    permission?: ProjectApplicationPermission
  ): Promise<number>;
  acceptsLegacyRevision(id: string, revision: number): Promise<boolean>;
  ownerId(actor: ProjectActor, id: string): Promise<string>;
  read(
    actor: ProjectActor,
    id: string,
    path: string,
    offset?: number,
    expectedVersion?: number,
    lines?: import('@keeco/contracts').ProjectFileLineRange
  ): Promise<
    ProjectFileRead & {
      fileId: string;
      projectId: string;
      folderRevision: number;
      mediaType?: string;
      instructions: {
        path: string;
        text: string;
      }[];
    }
  >;
  desktopFile(
    actor: ProjectActor,
    id: string,
    path: string,
    expectedVersion?: number
  ): Promise<{
    workspace: {
      root: string;
      dev: string;
      ino: string;
      fileDev: string;
      fileIno: string;
      size: string;
      mtimeNs: string;
      ctimeNs: string;
    };
    parts: string[];
    version: number;
    sizeBytes: number;
    modifiedAt: string;
  }>;
  readSessionImage(
    actor: ProjectActor,
    id: string,
    path: string
  ): Promise<Buffer<ArrayBufferLike> | null>;
  readBytes(
    actor: ProjectActor,
    id: string,
    path: string,
    expectedVersion?: number
  ): Promise<{
    file: ProjectFileView;
    fileId: string;
    bytes: Buffer<ArrayBufferLike>;
  }>;
  sourcePath(actor: ProjectActor, projectId: string, fileId: string): Promise<string>;
  definition(
    actor: ProjectActor,
    id: string,
    query: FileDefinitionQuery,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
  sourceInputs(
    actor: ProjectActor,
    id: string,
    paths: readonly string[]
  ): Promise<
    {
      path: string;
      digest: string;
      version: number;
      mode: number;
      bytes: Buffer;
    }[]
  >;
  sourceDigests(
    actor: ProjectActor,
    id: string,
    covers: (path: string) => boolean
  ): Promise<{
    [k: string]: string;
  }>;
  snapshot(actor: ProjectActor, id: string, sourcePaths?: readonly string[]): Promise<CodeSnapshot>;

  writeBound(
    actor: ProjectActor,
    id: string,
    input: FileWrite,
    dispatch: LocalWriteDispatch
  ): Promise<ProjectFileChange>;
  editBound(
    actor: ProjectActor,
    id: string,
    input: FileEditArguments,
    dispatch: LocalWriteDispatch
  ): ReturnType<ProjectFileStore['edit']>;
}
declare module '@keeco/cordis' {
  interface Context {
    workspaceFiles: LocalCodeFiles;
  }
}
