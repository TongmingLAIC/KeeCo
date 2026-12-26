import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApiError } from '@keeco/shared/api';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  SidebarLink,
  SidebarIconButton,
  SidebarItemButton,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { useMemo, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ChevronDown, ChevronRight, PanelLeft, Plus } from 'lucide-react';
import { sessionTitle } from '@keeco/shared/sessionTitle';
import { SessionHistoryLabel } from '../session/SessionHistoryLabel';
import { sessionPeers } from '../plugins/sessionPeers';
import { sessionNavigation } from '../plugins/sessionNavigation';
import { SessionActivityRow } from '../plugins/sessionActivity';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionProjectCatalog } from '@keeco/shared/pluginUI/sessionNavigation';
import type { WorkspaceSessionSidebarContribution } from '@keeco/shared/pluginUI/workspaceSessionSidebar';
import { listSessions } from '../session/sessionApi';
import { PinnedSessions } from '../session/PinnedSessions';
import { SidebarLoading, SidebarLoadingScope } from '../session/SidebarLoading';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
import { SessionActivityIndicator } from '../session/SessionActivityIndicator';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { useKeeHomeSession } from '../session/residentHomeSession';
import type { SessionSummary } from '../session/types';

const sidebar = optionalContribution<WorkspaceSessionSidebarContribution>(
  'workspace.sessionSidebar',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.sessionSidebar.ts',
    { eager: true, import: 'default' }
  )
);
const ProjectSidebar = sidebar?.Sidebar;
const EMPTY_PROJECT_CATALOG: SessionProjectCatalog = {
  projects: [],
  loading: false,
  revision: 0,
  error: '',
  retry: () => {},
  available: false,
  localFoldersAvailable: false,
  unavailableReason: undefined
};
const useProjectsCatalog = sidebar?.useProjectsCatalog ?? (() => EMPTY_PROJECT_CATALOG);
const projectNavigationGroups =
  sidebar?.projectNavigationGroups ??
  ((projects: SessionProjectCatalog['projects']) =>
    projects.map((project) => ({ ...project, members: [project] })));

const HISTORY_PREFERENCES_PREFIX = 'keeco.session.navigation.';
interface HistoryPreferences {
  recentCollapsed: boolean;
  scheduledCollapsed: boolean;
}
function historyPreferencesKey(identity: string) {
  return `${HISTORY_PREFERENCES_PREFIX}${identity}`;
}
function readHistoryPreferences(identity: string): HistoryPreferences {
  const fallback: HistoryPreferences = { recentCollapsed: false, scheduledCollapsed: true };
  try {
    const raw = JSON.parse(localStorage.getItem(historyPreferencesKey(identity)) ?? '{}');
    return {
      recentCollapsed: raw.recentCollapsed === true,
      scheduledCollapsed: raw.scheduledCollapsed !== false
    };
  } catch {
    return fallback;
  }
}

export interface WorkspaceSidebarHistoryProps {
  /** The mobile drawer keeps the original sheet presentation. */
  mobile?: boolean;
  /** Drawer-only data gate (historyAvailable); the rail sidebar is always resident. */
  available?: boolean;
  /** Unified session layout: hides the standalone-only tools and empty state. */
  unified?: boolean;
  /** Show the tools row (新会话 and the standalone column's collapse button). */
  showTools?: boolean;
  /** Drawer-only close authority for the sheet's own controls. */
  onClose?: () => void;
  /** Draft navigation guard shared with the session layout host. */
  beforeNavigate?: () => boolean;
  /** Startup skeleton gate computed by the session layout host (desktop only). */
  homeStartupVisible?: boolean;
  /** Startup skeleton feed: the project tree's own pending reads (desktop only). */
  onSidebarPendingChange?: (pending: boolean) => void;
  /** Startup skeleton feed: whether the first recent-list read still runs. */
  onFetchPendingChange?: (pending: boolean) => void;
  /** Collapsed rail: the column stays mounted but leaves the a11y tree. */
  hidden?: boolean;
  /** Controlled by the rail footer so the device picker shares the utility row. */
  device?: string;
  onDeviceChange?: (device: string) => void;
}

/**
 * The session column of the unified left sidebar: pinned sessions, the
 * project tree and the recent list on the rail sidebar's expanded state, or
 * the original mobile drawer sheet. This component owns the history reads so
 * the column stays resident on every application surface.
 */
export function WorkspaceSidebarHistory({
  mobile = false,
  available = true,
  unified = false,
  showTools = false,
  onClose,
  beforeNavigate,
  homeStartupVisible = true,
  onSidebarPendingChange,
  onFetchPendingChange,
  hidden = false,
  device,
  onDeviceChange
}: WorkspaceSidebarHistoryProps) {
  useInterfaceLanguage();
  const layout = useSharedSessionLayout();
  const location = useLocation();
  const { user, status } = useAuth();
  const activeId = location.pathname.startsWith('/session/')
    ? location.pathname.split('/')[2]
    : null;
  const routeDevice =
    new URLSearchParams(location.search).get(activeId ? 'device' : 'homeDevice') ?? '';
  const [localDevice, setLocalDevice] = useState(routeDevice);
  useEffect(() => setLocalDevice(routeDevice), [routeDevice]);
  const historyDevice = device ?? localDevice;
  const setHistoryDevice = onDeviceChange ?? setLocalDevice;
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sidebarPending, setSidebarPending] = useState(false);
  useEffect(() => onSidebarPendingChange?.(sidebarPending), [onSidebarPendingChange, sidebarPending]);
  const catalog = useProjectsCatalog();
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failedPage, setFailedPage] = useState<'first' | 'next'>();
  const error = failedPage && interfaceCopy('历史记录读取失败');
  const [historyRetry, setHistoryRetry] = useState(0);
  const [reload, setReload] = useState(0);
  const historyRequest = useRef(0);
  const historyLoaded = useRef(false);
  const identity = `${user?.tenantId}:${user?.id}`;
  const [loadedIdentity, setLoadedIdentity] = useState(identity);
  const fetchPending = status === 'authenticated' && !historyLoaded.current && !failedPage;
  useEffect(() => onFetchPendingChange?.(fetchPending), [onFetchPendingChange, fetchPending]);
  const awaitingTitle = sessions.some(
    (entry) => entry.title === '新的会话' && entry.id !== activeId
  );
  useEffect(() => {
    if (status !== 'authenticated' || !available || !awaitingTitle) return;
    // The mounted session reports title changes from its durable stream.
    // Reconcile only placeholders whose page has released that stream.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setReload((value) => value + 1);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [status, available, awaitingTitle, identity]);
  useEffect(() => {
    setSessions([]);
    setFailedPage(undefined);
    historyLoaded.current = false;
  }, [identity]);
  useEffect(() => {
    const request = ++historyRequest.current;
    let cancelled = false;
    if (status !== 'authenticated' || !available) return;
    // Focus-driven refreshes run silently once the list has loaded: flipping
    // the loading state on every refocus flipped the "显示更多会话" button to
    // "读取中…" over rendered content. Loading stays reserved for the first
    // load and user-initiated pagination (loadMore keeps setting it itself).
    const firstLoad = !historyLoaded.current;
    if (firstLoad) setLoading(true);
    setFailedPage(undefined);
    void (async () => {
      try {
        const page = await listSessions({ limit: 50 });
        if (!cancelled && request === historyRequest.current) {
          setSessions(page.sessions);
          setCursor(page.nextCursor);
          setLoadedIdentity(identity);
          historyLoaded.current = true;
        }
      } catch (cause) {
        if (!cancelled && request === historyRequest.current) {
          if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
            setSessions([]);
            setCursor(undefined);
          }
          setFailedPage('first');
        }
      } finally {
        if (!cancelled && request === historyRequest.current) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      historyRequest.current += 1;
    };
  }, [activeId, identity, status, reload, historyRetry, available]);
  useEffect(() => {
    const changed = () => setReload((value) => value + 1);
    window.addEventListener('keeco-projects-changed', changed);
    window.addEventListener('keeco-session-metadata-changed', changed);
    const resumed = () => {
      if (status === 'authenticated' && document.visibilityState !== 'hidden') changed();
    };
    window.addEventListener('focus', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      window.removeEventListener('keeco-projects-changed', changed);
      window.removeEventListener('keeco-session-metadata-changed', changed);
      window.removeEventListener('focus', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, [status]);
  async function loadMore() {
    if (!cursor || loading) return;
    const request = ++historyRequest.current;
    setLoading(true);
    setFailedPage(undefined);
    try {
      const page = await listSessions({ limit: 50, cursor });
      if (request !== historyRequest.current) return;
      setSessions((current) => [
        ...current,
        ...page.sessions.filter((row) => !current.some((item) => item.id === row.id))
      ]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (request !== historyRequest.current) return;
      const denied = cause instanceof ApiError && [401, 403].includes(cause.status);
      if (denied) {
        setSessions([]);
        setCursor(undefined);
      }
      setFailedPage(denied ? 'first' : 'next');
    } finally {
      if (request === historyRequest.current) setLoading(false);
    }
  }
  // Recent = standalone, non-project conversations only, newest first (the
  // server already orders by updated_at descending). Scheduled runs keep their
  // own section below. The KeeBot resident conversation is not a list entry:
  // it is reached through the rail's own window, never re-created.
  const keeHomeSessionId = useKeeHomeSession().homeSessionId;
  const visible = useMemo(
    () =>
      loadedIdentity === identity
        ? sessions.filter(
            (entry) =>
              !entry.projectId &&
              !entry.scheduledTask &&
              entry.id !== keeHomeSessionId
          )
        : [],
    [sessions, identity, loadedIdentity, keeHomeSessionId]
  );
  const scheduled = useMemo(
    () =>
      loadedIdentity === identity
        ? sessions.filter((entry) => entry.scheduledTask && !entry.projectId)
        : [],
    [loadedIdentity, identity, sessions]
  );
  // One history definition, presented in the desktop sidebar or the mobile home.
  const projectNames = useMemo(() => {
    const groups = projectNavigationGroups(catalog.projects);
    return (projectId?: string | null) =>
      projectId
        ? (groups.find((group) => group.members.some((member) => member.id === projectId))?.name ??
          catalog.projects.find((project) => project.id === projectId)?.name)
        : undefined;
  }, [catalog.projects]);
  const historyEntry = (entry: SessionSummary) => (
    <li key={entry.id}>
      <sessionNavigation.Menu session={entry}>
        <SessionActivityRow sessionId={entry.id}>
          <SidebarLink
            draggable={false}
            to={`/session/${encodeURIComponent(entry.id)}`}
            className="sess-history-entry"
            aria-current={entry.id === activeId ? 'page' : undefined}
            title={sessionTitle(entry)}
            onClick={() => {
              if (mobile) onClose?.();
            }}
          >
            <NativeAgentBadge
              iconOnly
              fallback={entry.scheduledTask ? 'automation' : 'keeco'}
              source={entry.externalAgent}
            />
            <SessionHistoryLabel
              session={entry}
              projectName={projectNames(entry.projectId)}
              updatedAt={entry.scheduledTask ? undefined : entry.updatedAt}
            />
            <SessionActivityIndicator sessionId={entry.id} />
            {entry.lifecycle === 'archived' ? <small>{interfaceCopy('归档')}</small> : null}
          </SidebarLink>
        </SessionActivityRow>
      </sessionNavigation.Menu>
    </li>
  );
  // One flat recent list; the scheduled section follows, collapsed by default.
  const preferenceKey = historyPreferencesKey(identity);
  const [historyPreferences, setHistoryPreferences] = useState(() =>
    readHistoryPreferences(identity)
  );
  useEffect(() => {
    setHistoryPreferences(readHistoryPreferences(identity));
  }, [identity]);
  const recentCollapsed = historyPreferences.recentCollapsed;
  const scheduledCollapsed = historyPreferences.scheduledCollapsed;
  function updateHistoryPreferences(next: Partial<HistoryPreferences>) {
    setHistoryPreferences((current) => {
      const value = { ...current, ...next };
      try {
        localStorage.setItem(preferenceKey, JSON.stringify(value));
      } catch {
        /* current navigation stays usable */
      }
      return value;
    });
  }
  const historyList = (
    <>
      {loading && !historyLoaded.current && !recentCollapsed ? (
        <SidebarLoading label={interfaceCopy('读取中…')} />
      ) : null}
      {error && (!recentCollapsed || (scheduled.length > 0 && !scheduledCollapsed)) ? (
        <LoadFailure
          title={error}
          onRetry={failedPage === 'next' ? loadMore : () => setHistoryRetry((value) => value + 1)}
          isFetching={loading}
        />
      ) : null}
      {(!unified || visible.length > 0 || error) && (
        <div className="sess-project-heading">
          <h2>
            <SidebarSectionButton
              htmlType="button"
              className="sess-section-toggle"
              aria-expanded={!recentCollapsed}
              aria-controls="session-history-list"
              onClick={() => updateHistoryPreferences({ recentCollapsed: !recentCollapsed })}
            >
              {interfaceCopy('最近会话')}
              {recentCollapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
            </SidebarSectionButton>
          </h2>
        </div>
      )}
      <div id="session-history-list" hidden={recentCollapsed}>
        {visible.length ? (
          <section className="sess-history-group">
            <ul>{visible.map(historyEntry)}</ul>
          </section>
        ) : null}
        {!loading && !error && !visible.length ? (
          unified ? (
            <div className="sess-history-empty-state">
              {/* The new-session entry stays only at the top of the sidebar. */}
              <p>
                <strong>{interfaceCopy('暂无会话')}</strong>
              </p>
              <p className="sess-muted">{interfaceCopy('使用上方“新会话”开始对话')}</p>
            </div>
          ) : (
            <StatusNotice as="p" tone="neutral" className="sess-muted">
              {interfaceCopy('暂无会话')}
            </StatusNotice>
          )
        ) : null}
      </div>
      {cursor && !recentCollapsed && !failedPage ? (
        <SidebarItemButton
          kind="pagination"
          htmlType="button"
          className="sess-text-button sess-history-pagination"
          disabled={loading}
          onClick={() => void loadMore()}
        >
          {loading ? interfaceCopy('读取中…') : interfaceCopy('显示更多会话')}
        </SidebarItemButton>
      ) : null}
      {scheduled.length > 0 && (
        <>
          <div className="sess-project-heading">
            <h2>
              <SidebarSectionButton
                htmlType="button"
                className="sess-section-toggle"
                aria-expanded={!scheduledCollapsed}
                aria-controls="scheduled-session-list"
                onClick={() =>
                  updateHistoryPreferences({ scheduledCollapsed: !scheduledCollapsed })
                }
              >
                {interfaceCopy('定时任务运行记录')}
                {scheduledCollapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
              </SidebarSectionButton>
            </h2>
          </div>
          <section
            className="sess-history-group"
            id="scheduled-session-list"
            hidden={scheduledCollapsed}
            aria-label={interfaceCopy('定时任务运行记录')}
          >
            <ul>{scheduled.map(historyEntry)}</ul>
          </section>
        </>
      )}
    </>
  );
  const deviceSwitcher =
    status === 'authenticated' ? (
      <MobileHomeDevices variant="sidebar" selected={historyDevice} onSelect={setHistoryDevice} />
    ) : null;
  return (
    <div className="sess-history-content" aria-hidden={hidden || undefined} inert={hidden || undefined}>
      {mobile ? deviceSwitcher : null}
      {(mobile || showTools) && !historyDevice ? (
        <div className="sess-history-tools">
          <SidebarLink
            kind="create"
            to={unified ? '/' : '/session'}
            state={unified ? { newConversation: true } : undefined}
            className="sess-new-session"
            onClick={() => {
              if (mobile) onClose?.();
            }}
          >
            <Plus size={16} />
            {interfaceCopy('新会话')}
          </SidebarLink>
          {!unified && (
            <SidebarIconButton
              htmlType="button"
              className="sess-icon-button"
              aria-label={interfaceCopy('收起会话历史')}
              onClick={() => onClose?.()}
            >
              <PanelLeft size={16} />
            </SidebarIconButton>
          )}
        </div>
      ) : null}
      <div
        className="sess-history-scroll"
        aria-busy={!mobile && !historyDevice && sidebarPending ? true : undefined}
      >
        {historyDevice ? (
          <sessionPeers.Navigation
            showDirectoryError={false}
            deviceId={historyDevice}
            refresh={reload}
            beforeNavigate={() => beforeNavigate?.() ?? true}
          />
        ) : (
          <SidebarLoadingScope
            overlay
            onPendingChange={mobile ? undefined : onSidebarPendingChange}
          >
            {/* Two resident partitions under the new-session button: recent
                conversations (pins, the recents list, scheduled runs) and
                project conversations (the project folder tree). */}
            {status === 'authenticated' ? (
              <div className="sess-partition sess-partition-recent">
                <PinnedSessions
                  heading={interfaceCopy('置顶')}
                  key={`pins:${identity}`}
                  activeId={activeId}
                  reload={reload}
                  onOpen={() => {
                    if (mobile) onClose?.();
                  }}
                />
                {historyList}
              </div>
            ) : null}
            {status === 'authenticated' ? (
              <div className="sess-partition sess-partition-projects">
                {ProjectSidebar ? (
                  <ProjectSidebar
                    catalog={catalog}
                    key={identity}
                    compactEmpty={unified}
                    sectionLabel={interfaceCopy('项目会话')}
                    activeId={activeId}
                    activeProjectId={
                      layout?.activeSession?.id === activeId
                        ? layout.activeSession.projectId
                        : sessions.find((session) => session.id === activeId)?.projectId
                    }
                    knownSessions={sessions}
                    reload={reload}
                    beforeNavigate={() => beforeNavigate?.() ?? true}
                    onOpen={() => {
                      if (mobile) onClose?.();
                    }}
                  />
                ) : null}
              </div>
            ) : null}
          </SidebarLoadingScope>
        )}
      </div>
    </div>
  );
}
