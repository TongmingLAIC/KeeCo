import type { ComponentType } from 'react';
import type { ProjectView } from '@keeco/contracts';
import type { SessionProjectCatalog } from './sessionNavigation';
import type { SessionSummary } from './sessionHistory';

export interface WorkspaceProjectGroup extends ProjectView {
  members: ProjectView[];
}

export interface WorkspaceProjectSidebarProps {
  catalog: SessionProjectCatalog;
  onOpen: () => void;
  beforeNavigate?: () => boolean;
  activeId?: string | null;
  activeProjectId?: string | null;
  reload?: number;
  compactEmpty?: boolean;
  home?: boolean;
  refreshingHistory?: boolean;
  knownSessions?: SessionSummary[];
  sectionLabel?: string;
}

export interface WorkspaceSessionSidebarContribution {
  Sidebar: ComponentType<WorkspaceProjectSidebarProps>;
  useProjectsCatalog(enabled?: boolean): SessionProjectCatalog;
  projectNavigationGroups(projects: ProjectView[]): WorkspaceProjectGroup[];
}
