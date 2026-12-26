import type { CapabilityProjectSeed } from '@keeco/shared/pluginUI/sessionWorkspace';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { ProjectAppearance, ProjectView, ProjectCatalogView } from '@keeco/contracts';
import type { ComponentType, MouseEvent } from 'react';
import type { SavedProjectFile } from '@keeco/shared/pluginUI/callPresentation';
import type { AuthUser } from '@keeco/shared/auth';
import type { DirectoryProject } from '../session/SessionDirectory';
import type { SessionSummary } from '../session/types';

export type ProjectFileAction = (path: string) => (() => void) | undefined;
export interface LocalFolderSelection {
  token: string;
  path: string;
  name: string;
}
interface SessionProjects {
  mobileDirectory(opts: {
    catalog: { projects: ProjectView[]; loading: boolean; error: string };
    user: AuthUser | null | undefined;
    sessions: readonly SessionSummary[];
    grouped: boolean;
    active: boolean;
    selecting: boolean;
    guard: (event: MouseEvent<HTMLAnchorElement>) => void;
  }): {
    projects: DirectoryProject[];
    byId: Map<string, DirectoryProject>;
    names: Map<string, string>;
    waitingForProject: boolean;
  };
  CapabilityProjectDialog: ComponentType<{
    onClose(): void;
    canAuthor: boolean;
    seed?: CapabilityProjectSeed;
  }>;
  CreateDialog: ComponentType<{
    open: boolean;
    onClose: () => void;
    onCreated: (project: ProjectView) => void;
    onAfterClose?: () => void;
    useImmediately?: boolean;
    initialName?: string;
  }>;
  useTurnFiles(
    projectId: string | null | undefined,
    files?: readonly SavedProjectFile[],
    openReceipt?: (resourceId: string, versionRef: string) => void
  ): ProjectFileAction | undefined;
  TurnFiles: ComponentType<{
    files: readonly SavedProjectFile[];
    fileAction: ProjectFileAction;
    list: boolean;
  }>;
  Picker: ComponentType<{
    projectId: string | null;
    disabled?: boolean;
    onSelect: (project: ProjectView | null) => void;
    label?: string;
    triggerLabel?: string;
    allowCreate?: boolean;
  }>;
  Mark: ComponentType<{
    appearance?: ProjectAppearance;
    size?: number;
    state?: 'expanded' | 'collapsed';
  }>;
  FolderLocation: ComponentType<{ path: string; primary?: boolean }>;
  RevisionBody: ComponentType<{
    file: { projectId: string; path: string; version: number; digest: string };
  }>;
  readProjectFileBlob(
    id: string,
    path: string,
    expectedVersion: number,
    signal: AbortSignal,
    expectedDigest?: string,
    sessionId?: string
  ): Promise<Blob>;
  message(error: unknown): string;
  getProject(id: string): Promise<{ project: ProjectView }>;
  managementHref(id: string): string;
  listProjects(): Promise<ProjectCatalogView>;
}
export const sessionProjects = optionalContribution<SessionProjects>(
  'session.projects',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.projects.ts',
    { eager: true, import: 'default' }
  )
);
export const useTurnFiles = sessionProjects?.useTurnFiles ?? (() => undefined);
