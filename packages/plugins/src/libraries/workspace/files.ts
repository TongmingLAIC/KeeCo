import type {
  ProjectFileStore,
  FileWrite,
  FileEdit,
  FileRemove,
  FileSearch
} from '@keeco/session/project-files';
import { z } from 'zod';
import {
  projectFilePathSchema,
  type NativeToolDispatchReference,
  type ProjectFileGlob,
  type ProjectFilePathIndex,
  type ProjectFileLineRange,
  type ProjectFileRead
} from '@keeco/contracts';
export const definitionQuerySchema = z.strictObject({
  path: projectFilePathSchema,
  expectedVersion: z.number().int().positive(),
  line: z.number().int().positive(),
  column: z.number().int().positive()
});
export type FileDefinitionQuery = z.infer<typeof definitionQuerySchema>;
export interface ProjectFileCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
}

export type FileEditArguments = Omit<FileEdit, 'replaceAll'> & { replaceAll?: boolean };

export interface ProjectFileToolsPort {
  definition?(input: ProjectFileCall & FileDefinitionQuery): Promise<Record<string, unknown>>;
  list(
    input: ProjectFileCall & { prefix?: string }
  ): Promise<Awaited<ReturnType<ProjectFileStore['list']>> & { projectId: string; note: string }>;
  read(
    input: ProjectFileCall & {
      path: string;
      offset: number;
      expectedVersion?: number;
      lines?: ProjectFileLineRange;
    }
  ): Promise<ProjectFileRead & { projectId?: string; mediaType?: string }>;
  glob(
    input: ProjectFileCall & ProjectFileGlob
  ): Promise<ProjectFilePathIndex & { projectId: string }>;
  search(
    input: ProjectFileCall & FileSearch & { limit: number }
  ): Promise<Awaited<ReturnType<ProjectFileStore['search']>> & { projectId: string; note: string }>;
  write(
    input: ProjectFileCall & FileWrite & { native?: NativeToolDispatchReference }
  ): Promise<{ file: Awaited<ReturnType<ProjectFileStore['write']>>; note: string }>;
  edit(
    input: ProjectFileCall & FileEditArguments & { native?: NativeToolDispatchReference }
  ): ReturnType<ProjectFileStore['edit']>;
  remove(input: ProjectFileCall & FileRemove): ReturnType<ProjectFileStore['remove']>;
  observe(input: ProjectFileCall & { path: string }): ReturnType<ProjectFileStore['observeNode']>;
  mkdir(input: ProjectFileCall & { path: string }): ReturnType<ProjectFileStore['createDirectory']>;
  move(
    input: ProjectFileCall & Parameters<ProjectFileStore['move']>[2]
  ): ReturnType<ProjectFileStore['move']>;
  copy(
    input: ProjectFileCall & Parameters<ProjectFileStore['copy']>[2]
  ): ReturnType<ProjectFileStore['copy']>;
  remove_node(
    input: ProjectFileCall & Parameters<ProjectFileStore['removeNode']>[2]
  ): ReturnType<ProjectFileStore['removeNode']>;
}

export interface ProjectFileToolHost {
  projectFiles?: ProjectFileToolsPort;
  /** Whether this Run can call data.ingest, the only tool that parses documents in the workspace. */
  parsesDocuments?(actor: ProjectFileCall['actor']): Promise<boolean>;
}
