import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { BrowserActivityProvider, BrowserActivityRow } from './BrowserActivityIndicator';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, SplitHandle } from '@keeco/components/basic';
import { sessionTitle } from './sessionTitle';
import { SessionHistoryLabel } from './SessionHistoryLabel';
import { RemoteSessionNavigation } from './RemoteSessionNavigation';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { HomeStartupSkeleton } from '../desktop/HomeStartupSkeleton';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  SidebarLink,
  SidebarIconButton,
  SidebarItemButton,
  SidebarNavigation,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { useNativeOverlayBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { isDesktopHome } from '../desktop/isDesktopHome';
import { isSettingsManagedPath, settingsPageTitle } from '../settings/settingsNavigation';
import '../workspace/MobileNavigation.css';
/**
 * 统一 Session — layout shell: history sidebar + the session surface.
 * The application host retains one history sidebar, shown within the home area.
 * Nested session routes reuse its context. History and conversation share the
 * same Session authority.
 */

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronRight, Clock, PanelLeft, Plus, X } from 'lucide-react';
import { NavigationMenuIcon } from '@keeco/components/basic/NavigationMenuIcon';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ApiError } from '@keeco/shared/api';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { hasOwnedRouteBack, useNativeRouteBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { listSessions } from './sessionApi';
import { SidebarProjects, type ProjectDisplayMode } from './ProjectNavigation';
import { projectNavigationGroups } from './projectNavigationGroups';
import { useProjectsCatalog } from './ProjectControls';
import './session.css';
import type { SessionSummary } from './types';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { SessionProjectMenu } from './SessionProjectMenu';
import { PinnedSessions } from './PinnedSessions';
import { SidebarLoading, SidebarLoadingScope } from './SidebarLoading';
import {
  SessionActivityProvider,
  SessionActivityIndicator,
  type ActiveSessionActivity
} from './SessionActivityIndicator';

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!element) return false;
  if (element.closest('[role="dialog"], [role="menu"], input, textarea, select')) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const value = node.getAttribute('contenteditable');
    if (value === null) continue;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false') return false;
    if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') return true;
  }
  return false;
}

export interface SessionLayoutContext {
  setProjectFilesOpener?: (open: ((id: string, name: string) => void) | undefined) => void;
  openProjectFiles?: (id: string, name: string) => void;
  recentHistory?: {
    sessions: SessionSummary[];
    loading: boolean;
    error?: string | undefined;
  };
  mobileSidebarHistory?: ReactNode;
  reportHomeStartupPending?: ((pending: boolean | undefined) => void) | undefined;
  reportWorkspaceOpen?: (open: boolean) => void;
  toggleHistory: () => void;
  beforeNavigate?: () => boolean;
  historyOpen: boolean;
  historyPanelId: string;
  refreshHistory: () => void;
  setDraftNavigationGuard?: (guard: (() => boolean) | undefined) => void;
  reportActiveSession?: (session: ActiveSessionActivity | null) => void;
}

const SharedSessionLayout = createContext<SessionLayoutContext | undefined>(undefined);
const HISTORY_WIDTH_KEY = 'keeco.session.history-width';
const HISTORY_WIDTH_MIN = 200;
const HISTORY_WIDTH_MAX = 520;
const HISTORY_WIDTH_MAIN_RESERVE = 480;
const HISTORY_WIDTH_FLOOR_UNIFIED = 240;
const HISTORY_WIDTH_FLOOR_SESSION = 240;
/** Share of the viewport used until the reader drags the column. */
const HISTORY_WIDTH_RATIO = 0.17;
const HISTORY_WIDTH_PREFERRED_CAP = 360;

function storedHistoryWidth() {
  try {
    const raw = localStorage.getItem(HISTORY_WIDTH_KEY);
    if (raw == null || raw === '') return null;
    const value = Number(raw);
    if (!Number.isFinite(value)) return null;
    return Math.round(Math.min(HISTORY_WIDTH_MAX, Math.max(HISTORY_WIDTH_MIN, value)));
  } catch {
    return null;
  }
}

function preferredHistoryWidth(floor: number, viewportWidth: number) {
  const span = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0;
  const ratioWidth = Math.min(HISTORY_WIDTH_PREFERRED_CAP, Math.round(span * HISTORY_WIDTH_RATIO));
  return Math.min(HISTORY_WIDTH_MAX, Math.max(HISTORY_WIDTH_MIN, floor, ratioWidth));
}
export function useSharedSessionLayout() {
  useInterfaceLanguage();
  return useContext(SharedSessionLayout);
}

interface SessionLayoutProps {
  children?: ReactNode;
  navigation?: ReactNode;
  /** Session/project navigation belongs to the home area, not other applications. */
  historyAvailable?: boolean;
  /**
   * Host-owned refusal for a native hardware-BACK route pop (the workspace
   * host's document-dirty warnings). Returning false refuses the pop, the
   * same protection beforeunload gives the page on the web.
   */
  routeBackRefusal?: () => boolean;
}

/** Nested session routes reuse the host's history rather than mount a second sidebar. */
export default function SessionLayout(props: SessionLayoutProps) {
  useInterfaceLanguage();
  const shared = useSharedSessionLayout();
  const { user } = useAuth();
  if (shared) return <Outlet context={shared} />;
  return (
    <div
      key={JSON.stringify([user?.tenantId, user?.id])}
      className={`sess-frame${props.navigation ? ' unified-workspace-frame' : ''}`}
    >
      <LoadFailureScope
        dismissible
        summary={interfaceCopy('部分内容暂时无法加载')}
        visible={props.historyAvailable}
      >
        <SessionLayoutHost {...props} />
      </LoadFailureScope>
    </div>
  );
}

function SessionLayoutHost({
  children,
  navigation,
  historyAvailable = true,
  routeBackRefusal
}: SessionLayoutProps) {
  const interfaceLanguage = useInterfaceLanguage();
  const projectFilesOpener = useRef<((id: string, name: string) => void) | undefined>(undefined);
  const setProjectFilesOpener = useCallback(
    (open: ((id: string, name: string) => void) | undefined) => {
      projectFilesOpener.current = open;
    },
    []
  );
  const location = useLocation();
  const navigate = useNavigate();
  const navigationGuard = useRef<(() => boolean) | undefined>(undefined);
  const setDraftNavigationGuard = useCallback((guard: (() => boolean) | undefined) => {
    navigationGuard.current = guard;
  }, []);
  const mobile = useCompactViewport();
  const { user, status } = useAuth();
  const desktopWindow = useDesktopWindow();
  const activeId = location.pathname.startsWith('/session/')
    ? location.pathname.split('/')[2]
    : null;
  const routeDevice =
    new URLSearchParams(location.search).get(activeId ? 'device' : 'homeDevice') ?? '';
  const [historyDevice, setHistoryDevice] = useState(routeDevice);
  useEffect(() => setHistoryDevice(routeDevice), [routeDevice]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, reportActiveSession] = useState<ActiveSessionActivity | null>(null);
  const [workspaceOpen, reportWorkspaceOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(() => !mobile);
  const historyPanelId = useId();
  const historyVisible = (mobile || historyAvailable) && historyOpen;
  const [sidebarPending, setSidebarPending] = useState(false);
  const [homePending, setHomePending] = useState<boolean>();
  const homeRoute = Boolean(navigation) && isDesktopHome(location);
  // The startup overlay belongs to the first home opening. Later updates are local.
  const [homeStartupComplete, setHomeStartupComplete] = useState(!homeRoute);
  const defaultHistoryWidth = navigation
    ? HISTORY_WIDTH_FLOOR_UNIFIED
    : HISTORY_WIDTH_FLOOR_SESSION;
  const historyPanel = useRef<HTMLElement>(null);
  const historyDrag = useRef<{ x: number; width: number } | null>(null);
  const historyWidthCustom = useRef(storedHistoryWidth() != null);
  const [historyWidth, setHistoryWidth] = useState(
    () =>
      storedHistoryWidth() ??
      preferredHistoryWidth(
        defaultHistoryWidth,
        typeof window === 'undefined' ? 0 : window.innerWidth
      )
  );
  const [historyResizing, setHistoryResizing] = useState(false);
  const maxHistoryWidth = useCallback(() => {
    const hostWidth = historyPanel.current?.parentElement?.getBoundingClientRect().width ?? 0;
    if (hostWidth < HISTORY_WIDTH_MIN + HISTORY_WIDTH_MAIN_RESERVE) return HISTORY_WIDTH_MAX;
    return Math.min(
      HISTORY_WIDTH_MAX,
      Math.max(HISTORY_WIDTH_MIN, hostWidth - HISTORY_WIDTH_MAIN_RESERVE)
    );
  }, []);
  const applyHistoryWidth = useCallback(
    (value: number) => {
      historyWidthCustom.current = true;
      const next = Math.round(Math.min(maxHistoryWidth(), Math.max(HISTORY_WIDTH_MIN, value)));
      setHistoryWidth(next);
      try {
        localStorage.setItem(HISTORY_WIDTH_KEY, String(next));
      } catch {
        // Private mode and disabled storage still keep the width for this visit.
      }
    },
    [maxHistoryWidth]
  );
  const resetHistoryWidth = useCallback(() => {
    historyWidthCustom.current = false;
    try {
      localStorage.removeItem(HISTORY_WIDTH_KEY);
    } catch {
      // The column still returns to the viewport proportion for this visit.
    }
    setHistoryWidth(preferredHistoryWidth(defaultHistoryWidth, window.innerWidth));
  }, [defaultHistoryWidth]);
  useEffect(() => {
    if (mobile) return;
    const apply = () => {
      if (historyWidthCustom.current) return;
      setHistoryWidth(preferredHistoryWidth(defaultHistoryWidth, window.innerWidth));
    };
    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, [defaultHistoryWidth, mobile]);
  const mobileHome = mobile && Boolean(navigation) && isDesktopHome(location);
  const conversationHeader =
    /^\/session(?:\/[^/]+)?\/?$/.test(location.pathname) &&
    !/^\/session\/agenda\/?$/.test(location.pathname);
  const settingsSurface = isSettingsManagedPath(location.pathname);
  const settingsDetail =
    settingsSurface &&
    (location.pathname !== '/settings' || Boolean(location.search || location.hash));
  const settingsReturnTo = location.state?.settingsReturnTo;
  const lastContentLocation = useRef('/');
  useEffect(() => {
    if (!settingsSurface) lastContentLocation.current = location.pathname + location.search;
  }, [settingsSurface, location.pathname, location.search]);
  const closeSettings = () => {
    if (!context.beforeNavigate?.()) return;
    navigate(
      typeof settingsReturnTo === 'string' &&
        settingsReturnTo.startsWith('/') &&
        !settingsReturnTo.startsWith('//') &&
        !isSettingsManagedPath(settingsReturnTo.split('?')[0])
        ? settingsReturnTo
        : lastContentLocation.current
    );
  };
  const sidebarRef = useRef<HTMLElement>(null);
  const historyReturnFocus = useRef<HTMLElement | null>(null);
  const openHistory = useCallback(() => {
    historyReturnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setHistoryOpen(true);
  }, []);
  const closeHistory = useCallback(() => {
    // Leave the subtree before React marks it hidden. Restore the opener after
    // the mobile content's inert state is removed by the existing effect cleanup.
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      (sidebarRef.current?.contains(focused) || historyPanel.current?.contains(focused))
    )
      focused.blur();
    historyDrag.current = null;
    setHistoryResizing(false);
    setHistoryOpen(false);
  }, []);
  const openNewSession = useCallback(() => {
    if (navigationGuard.current && !navigationGuard.current()) return;
    if (mobile) closeHistory();
    navigate(
      navigation ? '/' : '/session',
      navigation ? { state: { newConversation: true } } : undefined
    );
  }, [mobile, closeHistory, navigate, navigation]);
  useEffect(() => {
    if (desktopWindow?.foreground === false || !historyAvailable) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        isEditableShortcutTarget(event.target)
      )
        return;
      if (event.key.toLowerCase() === 'k' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        // The sidebar's badge advertises this shortcut for a fresh conversation.
        event.preventDefault();
        openNewSession();
      }
    };
    // Let focused editors handle their own keys before the new-conversation shortcut.
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [desktopWindow?.foreground, historyAvailable, navigation, openNewSession]);
  useNativeOverlayBackClaim(mobile && historyVisible, closeHistory);
  useEffect(() => {
    if (!mobile || !historyVisible) return;
    const previous = historyReturnFocus.current;
    sidebarRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [mobile, historyVisible]);
  // The route-level hardware BACK claim (native carrier only; asked only
  // when NO overlay is open — the shared Drawer/Modal claims outrank it).
  // Refusal by the existing draft/document guard authority CONSUMES the
  // press; an owned route back pops the EXISTING router exactly once (the
  // answer comes from the router's own history index — never a second stack
  // or a window.history.back double pop); only "no owned back and nothing
  // refused" reports unconsumed so the native side may run the platform
  // default back.
  useNativeRouteBackClaim(() => {
    if (navigationGuard.current && !navigationGuard.current()) return true;
    if (routeBackRefusal && !routeBackRefusal()) return true;
    if (hasOwnedRouteBack()) {
      navigate(-1);
      return true;
    }
    return false;
  });
  useLayoutEffect(() => {
    if (mobile) return;
    if (workspaceOpen) closeHistory();
    else setHistoryOpen(true);
  }, [mobile, workspaceOpen, closeHistory]);
  useEffect(() => {
    if (mobile) closeHistory();
  }, [location.pathname, location.search, mobile, closeHistory]);
  useEffect(() => {
    if (new URLSearchParams(location.search).get('navigation') === 'projects') openHistory();
  }, [location.pathname, location.search, openHistory]);
  useEffect(() => {
    if (!mobile || !historyOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeHistory();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [mobile, historyOpen, closeHistory]);
  const [scheduledCollapsed, setScheduledCollapsed] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const [displayMode, setDisplayMode] = useState<ProjectDisplayMode>('project');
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
  const initialSidebarPending =
    !mobile &&
    historyVisible &&
    !historyDevice &&
    (sidebarPending ||
      (status === 'authenticated' && (catalog.loading || (!historyLoaded.current && !failedPage))));
  const homeStarting = homeRoute && !homeStartupComplete;
  const homeStartupVisible =
    homeStarting && homePending !== undefined && (homePending || initialSidebarPending);
  useLayoutEffect(() => {
    if (!homeRoute || (homePending === false && !initialSidebarPending)) {
      setHomeStartupComplete(true);
    }
  }, [homeRoute, homePending, initialSidebarPending]);
  useEffect(() => {
    setSessions([]);
    setFailedPage(undefined);
    historyLoaded.current = false;
  }, [identity]);

  useEffect(() => {
    const request = ++historyRequest.current;
    let cancelled = false;
    if (status !== 'authenticated' || !historyAvailable) return;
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
  }, [activeId, identity, status, reload, historyRetry, historyAvailable]);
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
  const awaitingTitle = sessions.some(
    (entry) => entry.title === '新的会话' && entry.id !== activeSession?.id
  );
  useEffect(() => {
    if (status !== 'authenticated' || !(historyVisible || mobileHome) || !awaitingTitle) return;
    // The mounted session reports title changes from its durable stream.
    // Reconcile only placeholders whose page has released that stream.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setReload((value) => value + 1);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [status, historyVisible, mobileHome, awaitingTitle, identity]);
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
  const visible = useMemo(
    () =>
      loadedIdentity === identity
        ? sessions.filter(
            (entry) => displayMode === 'recent' || (!entry.projectId && !entry.scheduledTask)
          )
        : [],
    [sessions, identity, loadedIdentity, displayMode]
  );
  const scheduled = useMemo(
    () =>
      loadedIdentity === identity && displayMode !== 'recent'
        ? sessions.filter((entry) => entry.scheduledTask && !entry.projectId)
        : [],
    [loadedIdentity, identity, sessions, displayMode]
  );
  const groups = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const week = new Date(today);
    week.setDate(week.getDate() - 7);
    const values = new Map<string, SessionSummary[]>();
    for (const entry of visible) {
      const time = new Date(entry.updatedAt);
      const label =
        time >= today
          ? interfaceCopy('今天')
          : time >= yesterday
            ? interfaceCopy('昨天')
            : time >= week
              ? interfaceCopy('近 7 天')
              : interfaceCopy('更早');
      values.set(label, [...(values.get(label) ?? []), entry]);
    }
    return [...values.entries()];
  }, [visible, interfaceLanguage]);

  const context = useMemo<SessionLayoutContext>(
    () => ({
      setProjectFilesOpener,
      openProjectFiles: (id, name) => {
        projectFilesOpener.current?.(id, name);
        if (mobile) closeHistory();
      },
      refreshHistory: () => setReload((value) => value + 1),
      setDraftNavigationGuard,
      reportActiveSession,
      reportWorkspaceOpen,
      historyOpen: historyVisible,
      historyPanelId,
      toggleHistory: () => (historyVisible ? closeHistory() : openHistory()),
      beforeNavigate: () => {
        if (navigationGuard.current && !navigationGuard.current()) return false;
        if (mobile) closeHistory();
        return true;
      }
    }),
    [
      historyVisible,
      historyPanelId,
      setDraftNavigationGuard,
      mobile,
      setProjectFilesOpener,
      closeHistory,
      openHistory
    ]
  );

  // One history definition, presented in the desktop sidebar or the mobile home.
  // Other mobile pages expose it inside the push navigation.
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
      <SessionProjectMenu session={entry}>
        <BrowserActivityRow sessionId={entry.id}>
          <SidebarLink
            draggable={false}
            to={`/session/${encodeURIComponent(entry.id)}`}
            className="sess-history-entry"
            aria-current={entry.id === activeId ? 'page' : undefined}
            title={sessionTitle(entry)}
            onClick={() => {
              if (mobile) closeHistory();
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
              updatedAt={entry.scheduledTask ? undefined : formatDateTime(entry.updatedAt)}
            />
            <SessionActivityIndicator sessionId={entry.id} />
            {entry.lifecycle === 'archived' ? <small>{interfaceCopy('归档')}</small> : null}
          </SidebarLink>
        </BrowserActivityRow>
      </SessionProjectMenu>
    </li>
  );
  // Merged browsing lists recent conversations first; the project tree follows.
  const historyList = (
    <>
      {loading && !historyLoaded.current && !historyCollapsed ? (
        <SidebarLoading label={interfaceCopy('读取中…')} />
      ) : null}
      {error && (!historyCollapsed || (scheduled.length > 0 && !scheduledCollapsed)) ? (
        <LoadFailure
          title={error}
          onRetry={failedPage === 'next' ? loadMore : () => setHistoryRetry((value) => value + 1)}
          isFetching={loading}
        />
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
                onClick={() => setScheduledCollapsed((collapsed) => !collapsed)}
              >
                {interfaceCopy('定时任务运行记录')}
                {scheduledCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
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
      {(!navigation || visible.length > 0 || error) && (
        <div
          className={
            displayMode === 'recent'
              ? 'sess-project-heading'
              : 'sess-project-heading sess-unassigned-heading'
          }
        >
          <h2>
            <SidebarSectionButton
              htmlType="button"
              className="sess-section-toggle"
              aria-expanded={!historyCollapsed}
              aria-controls="session-history-list"
              onClick={() => setHistoryCollapsed((value) => !value)}
            >
              {displayMode === 'recent' ? interfaceCopy('最近会话') : interfaceCopy('未归入项目')}
              {historyCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </SidebarSectionButton>
          </h2>
        </div>
      )}
      <div id="session-history-list" hidden={historyCollapsed}>
        {groups.map(([label, entries]) => (
          <section className="sess-history-group" key={label}>
            <h2>
              <Clock size={12} aria-hidden />
              {label}
            </h2>
            <ul>{entries.map(historyEntry)}</ul>
          </section>
        ))}
        {!navigation && !loading && !error && !visible.length ? (
          <StatusNotice as="p" tone="neutral" className="sess-muted">
            {displayMode === 'recent'
              ? interfaceCopy('暂无会话')
              : interfaceCopy('暂无未归入项目的会话')}
          </StatusNotice>
        ) : null}
      </div>
      {cursor && !historyCollapsed && !failedPage ? (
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
    </>
  );
  const historyContent = (devicePicker = true) => {
    const deviceSwitcher =
      devicePicker && status === 'authenticated' ? (
        <MobileHomeDevices variant="sidebar" selected={historyDevice} onSelect={setHistoryDevice} />
      ) : null;
    return (
      <div className="sess-history-content">
        {mobile ? deviceSwitcher : null}
        {devicePicker && (!mobile || !navigation || !historyDevice) && (
          <div className="sess-history-tools">
            {!historyDevice && (
              <SidebarLink
                kind="create"
                to={navigation ? '/' : '/session'}
                state={navigation ? { newConversation: true } : undefined}
                className="sess-new-session"
                onClick={() => {
                  if (mobile) closeHistory();
                }}
              >
                <Plus size={15} />
                {interfaceCopy('新会话')}
              </SidebarLink>
            )}
            {/* The unified workspace collapses history from the rail toggle. */}
            {!navigation && (
              <SidebarIconButton
                htmlType="button"
                className="sess-icon-button"
                aria-label={interfaceCopy('收起会话历史')}
                style={historyDevice ? { marginInlineStart: 'auto' } : undefined}
                onClick={() => closeHistory()}
              >
                <PanelLeft size={16} />
              </SidebarIconButton>
            )}
          </div>
        )}
        <div
          className="sess-history-scroll"
          aria-busy={!mobile && !historyDevice && sidebarPending ? true : undefined}
        >
          {devicePicker && historyDevice ? (
            <RemoteSessionNavigation
              showDirectoryError={false}
              deviceId={historyDevice}
              refresh={reload}
              beforeNavigate={() => navigationGuard.current?.() ?? true}
            />
          ) : (
            <SidebarLoadingScope
              overlay
              showNotice={!homeStartupVisible}
              onPendingChange={mobile ? undefined : setSidebarPending}
            >
              {status === 'authenticated' ? (
                <PinnedSessions
                  heading={mobile ? interfaceCopy('置顶') : undefined}
                  key={`pins:${identity}`}
                  activeId={activeId}
                  reload={reload}
                  onOpen={() => {
                    if (mobile) closeHistory();
                  }}
                />
              ) : null}
              {status === 'authenticated' && displayMode === 'recent' ? historyList : null}
              {status === 'authenticated' ? (
                <SidebarProjects
                  catalog={catalog}
                  key={identity}
                  compactEmpty={Boolean(navigation)}
                  activeId={activeId}
                  activeProjectId={
                    activeSession?.id === activeId
                      ? activeSession.projectId
                      : sessions.find((session) => session.id === activeId)?.projectId
                  }
                  knownSessions={sessions}
                  reload={reload}
                  onModeChange={setDisplayMode}
                  beforeNavigate={() => navigationGuard.current?.() ?? true}
                  onOpen={() => {
                    if (mobile) closeHistory();
                  }}
                />
              ) : null}
              {status !== 'authenticated' || displayMode !== 'recent' ? historyList : null}
            </SidebarLoadingScope>
          )}
        </div>
        {mobile ? null : deviceSwitcher}
      </div>
    );
  };

  return (
    <SharedSessionLayout.Provider
      value={{
        ...context,
        recentHistory: {
          sessions: loadedIdentity === identity ? sessions : [],
          loading: loading || (status === 'authenticated' && loadedIdentity !== identity && !error),
          error
        },
        mobileSidebarHistory: mobile && historyAvailable ? historyContent() : undefined,
        reportHomeStartupPending: homeStarting ? setHomePending : undefined
      }}
    >
      <BrowserActivityProvider
        key={identity}
        enabled={
          status === 'authenticated' &&
          historyAvailable &&
          !user?.unavailableFeatures?.includes('interactionResources')
        }
      >
        <SessionActivityProvider
          key={identity}
          active={activeSession}
          enabled={status === 'authenticated' && historyAvailable}
        >
          <div
            className={`sess-root${navigation ? ' unified-workspace' : ''}`}
            inert={homeStartupVisible || undefined}
            data-history-open={historyVisible}
            data-mobile-conversation={mobile && conversationHeader}
            onClickCapture={(event) => {
              const anchor = (event.target as Element).closest('a');
              if (
                (anchor?.getAttribute('href')?.startsWith('/session') ||
                  anchor?.classList.contains('sess-new-session')) &&
                !(mobile && anchor?.hasAttribute('aria-expanded')) &&
                navigationGuard.current &&
                !navigationGuard.current()
              ) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
            {!mobile && navigation}
            {mobile ? (
              <aside
                ref={sidebarRef}
                className="workspace-mobile-sidebar"
                aria-label={interfaceCopy('主导航')}
                inert={!historyVisible}
                aria-hidden={!historyVisible}
              >
                {navigation}
                {!navigation && historyAvailable && (
                  <nav
                    className="sess-history sess-history-sheet"
                    aria-label={interfaceCopy('会话历史')}
                  >
                    {historyContent()}
                  </nav>
                )}
              </aside>
            ) : (
              <SidebarNavigation
                ref={historyPanel}
                compact={Boolean(navigation)}
                id={historyPanelId}
                className="sess-history sess-history-column"
                aria-label={interfaceCopy('会话历史')}
                aria-hidden={!historyVisible}
                inert={!historyVisible}
                hidden={!historyAvailable}
                data-resizing={historyResizing || undefined}
                style={{
                  width: historyWidth,
                  flexBasis: historyWidth,
                  marginInlineEnd: historyVisible ? 0 : -historyWidth
                }}
              >
                {historyVisible ? (
                  <SplitHandle
                    edge="right"
                    active={historyResizing}
                    aria-label={interfaceCopy('调整会话列表宽度')}
                    aria-valuemin={HISTORY_WIDTH_MIN}
                    aria-valuemax={HISTORY_WIDTH_MAX}
                    aria-valuenow={historyWidth}
                    title={interfaceCopy('拖动调整宽度；双击恢复默认比例')}
                    onDoubleClick={resetHistoryWidth}
                    onKeyDown={(event) => {
                      const step = event.shiftKey ? 80 : 24;
                      const next =
                        event.key === 'ArrowRight'
                          ? historyWidth + step
                          : event.key === 'ArrowLeft'
                            ? historyWidth - step
                            : event.key === 'Home'
                              ? HISTORY_WIDTH_MIN
                              : event.key === 'End'
                                ? maxHistoryWidth()
                                : undefined;
                      if (next === undefined) return;
                      event.preventDefault();
                      applyHistoryWidth(next);
                    }}
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      event.preventDefault();
                      historyDrag.current = {
                        x: event.clientX,
                        width: historyPanel.current?.getBoundingClientRect().width || historyWidth
                      };
                      setHistoryResizing(true);
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                      if (!historyDrag.current) return;
                      applyHistoryWidth(
                        historyDrag.current.width + event.clientX - historyDrag.current.x
                      );
                    }}
                    onPointerUp={(event) => {
                      historyDrag.current = null;
                      setHistoryResizing(false);
                      if (event.currentTarget.hasPointerCapture(event.pointerId))
                        event.currentTarget.releasePointerCapture(event.pointerId);
                    }}
                    onPointerCancel={() => {
                      historyDrag.current = null;
                      setHistoryResizing(false);
                    }}
                    onLostPointerCapture={() => {
                      historyDrag.current = null;
                      setHistoryResizing(false);
                    }}
                  />
                ) : null}
                {historyContent()}
              </SidebarNavigation>
            )}
            <main
              key={identity}
              className="sess-main"
              inert={mobile && historyVisible ? true : undefined}
            >
              {mobile && navigation && !mobileHome && !conversationHeader && (
                <header className="mobile-page-header">
                  <Button
                    htmlType="button"
                    aria-label={interfaceCopy(settingsDetail ? '返回设置' : '展开导航')}
                    className={settingsDetail ? undefined : 'mobile-navigation-trigger'}
                    icon={
                      settingsDetail ? (
                        <ChevronRight size={22} style={{ transform: 'rotate(180deg)' }} />
                      ) : (
                        <NavigationMenuIcon />
                      )
                    }
                    aria-expanded={settingsDetail ? undefined : historyVisible}
                    onClick={() => {
                      if (!settingsDetail) context.toggleHistory();
                      else if (context.beforeNavigate?.())
                        navigate('/settings', { state: location.state });
                    }}
                  ></Button>
                  <h1>
                    {settingsSurface
                      ? settingsPageTitle(location.pathname, location.search, location.hash)
                      : 'KeeCo'}
                  </h1>
                  <Button
                    htmlType="button"
                    aria-label={interfaceCopy(settingsSurface ? '关闭设置' : '返回首页')}
                    onClick={() => {
                      if (settingsSurface) {
                        closeSettings();
                        return;
                      }
                      if (context.beforeNavigate?.()) navigate('/');
                    }}
                  >
                    <X size={22} />
                  </Button>
                </header>
              )}
              {children ?? <Outlet context={context} />}
            </main>
            {mobile && historyVisible && (
              <Button
                className="mobile-navigation-dismiss"
                aria-label={interfaceCopy('收起导航')}
                onClick={() => closeHistory()}
              />
            )}
          </div>
          {homeStartupVisible && (
            <HomeStartupSkeleton
              compact={mobile}
              historyWidth={!mobile && historyVisible ? historyWidth : undefined}
              subjectId={authSubjectId(user)}
            />
          )}
        </SessionActivityProvider>
      </BrowserActivityProvider>
    </SharedSessionLayout.Provider>
  );
}
