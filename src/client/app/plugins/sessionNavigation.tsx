import { useMemo, type ComponentType, type ReactNode } from 'react';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionProjectCatalog as Catalog } from '@keeco/shared/pluginUI/sessionNavigation';
import { HomeNavigation } from '@keeco/shared/pluginUI/workspaceChrome';
import { SharedSessionLayout, type SessionLayoutContext } from '../session/SessionLayoutContext';
import type { SessionSummary } from '../session/types';
import { getSessionDetail } from '../session/sessionApi';
import { sessionReturnPath } from '../session/sessionReturnPath';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';
import { sessionHistory } from './sessionHistory';
import { withNavigationHost } from './SessionNavigationHost';

export type SessionHomeNavigation = { catalog?: Catalog };
type OpenFiles = (id: string, name: string) => void;
export interface SessionNavigationContext {
  setProjectFilesOpener?: (open: OpenFiles | undefined) => void;
  openProjectFiles?: OpenFiles;
}
type HistoryInput = {
  enabled: boolean;
  loaded: boolean;
  sessions: SessionSummary[];
  activeId: string | null | undefined;
  activeSession: { id: string; projectId?: string | null } | null;
  mobile: boolean;
  beforeNavigate(): boolean;
  closeHistory(): void;
  openHistory(): void;
};
type SidebarProps = {
  onOpen: () => void;
  beforeNavigate?: () => boolean;
  activeId?: string | null;
  activeProjectId?: string | null;
  onModeChange?: (mode: 'project' | 'recent') => void;
  reload?: number;
  compactEmpty?: boolean;
  home?: boolean;
  refreshingHistory?: boolean;
  knownSessions?: SessionSummary[];
  catalog: Catalog;
};
type Target = { href: string; title: string; subtitle?: string; state?: unknown };
type SwitchProps = {
  deviceId?: string;
  previous?: Target;
  activeProjectId?: string | null;
  activeSession?: SessionSummary;
  footer?: ReactNode;
};
type MenuSession = {
  id: string;
  title: string;
  scheduledTask?: boolean;
  projectId?: string | null;
};
interface NavViews {
  Provider: ComponentType<{ value: SessionLayoutContext; children: ReactNode }>;
  Sidebar: ComponentType<SidebarProps>;
  Switcher: ComponentType<SwitchProps>;
  DeviceDirectory: ComponentType<import('./sessionPeers').PeerDirectoryProps>;
  Menu: ComponentType<{
    session: MenuSession;
    children: ReactNode;
    actionIcon?: ReactNode;
    alwaysShowActions?: boolean;
  }>;
  MobileActions: ComponentType<{
    onClose: () => void;
    onSelect: () => void;
    onDelete: () => void;
    onChanged?: () => void;
    session: MenuSession;
  }>;
  useHistory(
    input: HistoryInput,
    grouped: (entry: SessionSummary) => boolean
  ): {
    context: SessionNavigationContext;
    home: { catalog: Catalog };
    sidebar: Omit<SidebarProps, 'onOpen'>;
    groupName(entry: SessionSummary): string | undefined;
    historyFirst: boolean;
    visible: SessionSummary[];
    sections: SessionSummary[];
    title: string;
    empty: string;
  };
  useMobileSwitchHistory(
    enabled: boolean,
    layout: SessionLayoutContext | undefined,
    history: typeof mobileHistory
  ): SwitchProps;
  subscribeChanges(changed: () => void): () => void;
}
const views = optionalContribution<NavViews>(
  'session.navigation',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.navigation.ts',
    { eager: true, import: 'default' }
  )
);
const useHistoryContribution = views?.useHistory ?? (() => undefined);
const useSwitchHistory = views?.useMobileSwitchHistory ?? (() => undefined);

function NavigationProvider({
  value,
  children
}: {
  value: SessionLayoutContext;
  children: ReactNode;
}) {
  const href = value.recentHistory?.home?.href;
  const beforeNavigate = value.beforeNavigate;
  const home = useMemo(() => ({ href, beforeNavigate }), [href, beforeNavigate]);
  const layout = (
    <SharedSessionLayout.Provider value={value}>{children}</SharedSessionLayout.Provider>
  );
  return (
    <HomeNavigation.Provider value={home}>
      {views ? <views.Provider value={value}>{layout}</views.Provider> : layout}
    </HomeNavigation.Provider>
  );
}

const grouped = (entry: SessionSummary) => !!sessionHistory(entry)?.grouped;

const mobileHistory = {
  title: mobileSessionTitle,
  returnPath: sessionReturnPath,
  async readSession(id: string, signal: AbortSignal) {
    const { session: row } = await getSessionDetail(id, signal);
    if (
      row.id === id &&
      row.lifecycle !== 'tombstoned' &&
      !row.externalHistoryOnly &&
      !row.remoteAccess
    )
      return row;
  }
};

export const sessionNavigation = {
  ...views,
  Provider: NavigationProvider,
  Menu: views?.Menu ?? (({ children }: { children: ReactNode }) => <>{children}</>),
  Sidebar: views && withNavigationHost(views.Sidebar),
  Switcher: views && withNavigationHost(views.Switcher),
  useHistory(input: HistoryInput) {
    return useHistoryContribution(input, grouped);
  },
  useMobileSwitchHistory(enabled: boolean, layout: SessionLayoutContext | undefined) {
    return useSwitchHistory(enabled, layout, mobileHistory);
  }
};
