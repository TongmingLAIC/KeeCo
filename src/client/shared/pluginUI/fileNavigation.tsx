import { createContext, useContext, type ReactNode } from 'react';
import type { FileEntry } from '@keeco/shared/api/types/files';
import type {
  ProjectFileView,
  RepositoryReviewReference,
  RepositoryComparisonReference
} from '@keeco/contracts';

/** A hosting workspace decides where a file opens; file identity and viewers stay shared. */
const FileOpenContext = createContext<((entry: FileEntry) => boolean | Promise<boolean>) | null>(
  null
);
export type ProjectFileRevision = Pick<ProjectFileView, 'version' | 'digest'>;

export interface ProjectFileHost {
  openProjectReference?: (projectId: string, materialId: string, title: string) => void;
  openProjectFiles?: (projectId: string) => void;
  openProjectFile: (
    projectId: string,
    path: string,
    options?: { preview?: boolean; revision?: ProjectFileRevision }
  ) => void;
  openProjectChange?: (projectId: string, path: string) => void;
  openGit: (projectId: string) => void;
  openCapability?: (projectId: string) => void;
  openEnvironment?: (projectId: string) => void;
  openRepositoryComparison?: (reference: RepositoryComparisonReference) => void;
  openRepositoryReview?: (reference: RepositoryReviewReference) => void;
  /** Empty path guards every open editor in the project (e.g. branch checkout). */
  beforeFileChange?: (projectId: string, path: string) => Promise<boolean>;
  fileMoved?: (projectId: string, source: string, destination: string) => void;
  fileRemoved?: (projectId: string, path: string) => void;
}
const ProjectOpenContext = createContext<ProjectFileHost | null>(null);
export const FileBrowserNavigation = createContext<{
  showDirectory: () => void;
  activeFile?: FileEntry;
  beforeMutation: (entry?: FileEntry) => Promise<boolean>;
  afterMutation: () => Promise<void>;
} | null>(null);
export const useFileBrowserNavigation = () => useContext(FileBrowserNavigation);
export const useFileOpen = () => useContext(FileOpenContext);
export const useProjectOpen = () => useContext(ProjectOpenContext);
export function FileOpenProvider({
  openFile,
  project,
  children
}: {
  openFile: (entry: FileEntry) => boolean | Promise<boolean>;
  project?: ProjectFileHost;
  children: ReactNode;
}) {
  return (
    <ProjectOpenContext.Provider value={project ?? null}>
      <FileOpenContext.Provider value={openFile}>{children}</FileOpenContext.Provider>
    </ProjectOpenContext.Provider>
  );
}
export function projectFileTabKey(projectId: string, path: string, revision?: ProjectFileRevision) {
  return revision
    ? 'project-file-revision:' +
        JSON.stringify([projectId, path, revision.version, revision.digest])
    : `project-file:${projectId}:${path}`;
}
export function fileEntryKey(entry: Pick<FileEntry, 'kind' | 'id' | 'localFile'>) {
  // An immutable publication can have the same ID as its editable original.
  if (entry.kind === 'attachment' && entry.localFile) return 'local-attachment:' + entry.id;
  return `${entry.kind}:${entry.id}`;
}
