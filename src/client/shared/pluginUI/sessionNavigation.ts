import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
import type { ProjectView, ProjectCatalogView } from '@keeco/contracts';
import type { SessionDirectoryHost } from './sessionDirectory';
import type { HistoryEntry, SessionSummary } from './sessionHistory';

type Activity = 'running' | 'queued' | 'waiting';
export interface SessionProjectCatalog {
  projects: ProjectView[];
  loading: boolean;
  revision: number;
  error: string;
  retry(): void;
  available: boolean;
  localFoldersAvailable?: boolean;
  unavailableReason?: ProjectCatalogView['unavailableReason'];
}

export interface SessionNavigationLayout {
  historyOpen: boolean;
  historyPanelId: string;
  toggleHistory(): void;
  beforeNavigate?: () => boolean;
  mobileDeviceHistory?: ReactNode;
  recentHistory?: {
    sessions: SessionSummary[];
    activeSession?: SessionSummary | undefined;
    loading: boolean;
    error?: string | undefined;
    home?: {
      catalog?: SessionProjectCatalog;
      hasMore: boolean;
      moreFailed?: boolean;
      loadMore?: () => void;
      retry(): void;
    };
  };
}
export interface SessionNavigationHost {
  directory: SessionDirectoryHost;
  useGroupActivity(groupIds: readonly string[]): Activity | undefined;
  useActivity(id: string, liveRun: unknown): Activity | null;
  ActivityIndicator: ComponentType<{ id: string; activity: Activity }>;
  SessionActivityIndicator: ComponentType<{ sessionId: string }>;
  SessionHistoryLabel: ComponentType<{ session: HistoryEntry & { title: string } }>;
  SidebarLoading: ComponentType<{ label: string }>;
  SidebarLoadingScope: ComponentType<{ children: ReactNode }>;
  Indicators: ComponentType<{ projectIds?: readonly string[] }>;
  ActivityRow: ComponentType<{ sessionId: string; children: ReactNode }>;
  useLayout(): SessionNavigationLayout | undefined;
  useSelection(): {
    selecting: boolean;
    header: ReactNode;
    pinned: ReadonlySet<string>;
    byId: ReadonlyMap<string, unknown>;
  } | null;
  MobileSessionRow: ComponentType<{ id: string; children: ReactNode }>;
  pinnedFirst<T extends { id: string }>(rows: readonly T[], ids: readonly string[]): readonly T[];
  title(session: SessionSummary): string;
  excerpt(value: unknown): string;
}

export const SessionNavigationContext = createContext<SessionNavigationHost | null>(null);
export function useSessionNavigationHost() {
  const host = useContext(SessionNavigationContext);
  if (!host) throw new Error('Missing session navigation provider');
  return host;
}
