import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { BrowserActivityProvider, BrowserActivityRow } from './BrowserActivityIndicator';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, IconButton, ListItemButton, Modal, SplitHandle } from '@keeco/components/basic';
import { sessionTitle } from './sessionTitle';
import { SessionHistoryLabel } from './SessionHistoryLabel';
import { RemoteSessionNavigation } from './RemoteSessionNavigation';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ScheduledHistory } from './SessionHistoryGroups';
import {
  SidebarDirectory,
  SidebarLink,
  SidebarIconButton,
  SidebarItemButton,
  SidebarNavigation,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { useNativeOverlayBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { homeDeviceParams, isDesktopHome } from '../desktop/isDesktopHome';
import { isSettingsManagedPath, settingsPageTitle } from '../settings/settingsNavigation';
import '../workspace/MobileNavigation.css';
import { workspaceNavEntries } from '../workspace/workspaceNavEntries';
/**
 * 统一 Session — layout shell: history sidebar + the session surface.
 * The application host retains one history sidebar, shown within the home area.
 * Nested session routes reuse its context. History and conversation share the
 * same Session authority.
 */

import {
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
import { ChevronDown, ChevronRight, MessageSquare, PanelLeft, Plus, X } from 'lucide-react';
import {
  MobileShellActionBar,
  MobileShellProvider,
  MobileShellTopBar
} from '@keeco/components/mobile/MobileShell';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ApiError } from '@keeco/shared/api';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { hasOwnedRouteBack, useNativeRouteBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { listSessions } from './sessionApi';
import { SidebarProjects } from './ProjectNavigation';
import { projectNavigationGroups } from './projectNavigationGroups';
import { useProjectsCatalog } from './ProjectControls';
import {
  SharedSessionLayout,
  useSharedSessionLayout,
  type SessionLayoutContext
} from './SessionLayoutContext';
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

const HISTORY_WIDTH_KEY = 'keeco.session.history-width';
const HISTORY_WIDTH_MIN = 200;
const HISTORY_WIDTH_MAX = 520;
const HISTORY_WIDTH_MAIN_RESERVE = 480;
const HISTORY_WIDTH_FLOOR_UNIFIED = 260;
const HISTORY_WIDTH_FLOOR_SESSION = 280;
const HISTORY_WIDTH_RATIO = 0.22;
const HISTORY_WIDTH_PREFERRED_CAP = 315;

function storedHistoryWidth() {
  try {
    const raw = localStorage.getItem(HISTORY_WIDTH_KEY);
    if (raw == null || raw === '') return null;
    const value = Number(raw);
    if (!Number.isFinite(value)) return null;
    return Math.round(Math.min(HISTORY_WIDTH_MAX, Math.max(HISTORY_WIDTH_FLOOR, value)));
  } catch {
    return null;
  }
}

interface SessionLayoutProps {
  children?: ReactNode;
  navigation?: ReactNode;
  /** Session/project navigation belongs to the home area, not other applications. */
  historyAvailable?: boolean;
  historyVisited?: boolean;
  /**
   * Keep the history column available on every application surface of the
   * unified desktop workspace; compact viewports keep the surface-local
   * presentation that historyAvailable alone describes.
   */
  historyPersistent?: boolean;
  /**
   * Host-owned refusal for a native hardware-BACK route pop (the workspace
   * host's document-dirty warnings). Returning false refuses the pop, the
   * same protection beforeunload gives the page on the web.
   */
  routeBackRefusal?: () => boolean;
  /** Right dock tool panel; only the unified workspace host mounts one. */
  toolPanel?: ReactNode;
}

/** Nested session routes reuse the host's history rather than mount a second sidebar. */
export default function SessionLayout(props: SessionLayoutProps) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const shared = useSharedSessionLayout();
  const { user } = useAuth();
  if (shared) return <Outlet context={shared} />;
  return (
    <div
      key={JSON.stringify([authSubjectId(user), user?.tenantId, user?.id])}
      className={`sess-frame${props.navigation ? ' unified-workspace-frame' : ''}`}
    >
      <LoadFailureScope
        dismissible
        summary={interfaceCopy('部分内容暂时无法加载')}
        visible={
          mobile ? props.historyAvailable : props.historyAvailable || props.historyPersistent
        }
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
  historyVisited = historyAvailable,
  historyPersistent = false,
  routeBackRefusal,
  toolPanel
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
  const mobile = useMobileForm();
  const tablet = useTabletForm();
  // The unified desktop workspace keeps the history column on every surface;
  // compact viewports keep it to the surfaces historyAvailable describes.
  const historyColumnAvailable = mobile ? historyAvailable : historyAvailable || historyPersistent;
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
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
  const [historyOpen, setHistoryOpen] = useState(() => !mobile);
  const historyPanelId = useId();
  const historyVisible = (mobile || historyColumnAvailable) && historyOpen;
  const [sidebarPending, setSidebarPending] = useState(false);
  const historyPanel = useRef<HTMLElement>(null);
  const historyDrag = useRef<{ x: number; width: number } | null>(null);
  const [customHistoryWidth, setCustomHistoryWidth] = useState(storedHistoryWidth);
  const [availableWidth, setAvailableWidth] = useState(() =>
    typeof window === 'undefined' ? 0 : window.innerWidth
  );
  const [historyResizing, setHistoryResizing] = useState(false);
  useLayoutEffect(() => {
    const host = historyPanel.current?.parentElement;
    if (mobile || !host) return;
    const rail = host.querySelector<HTMLElement>(':scope > .workspace-rail');
    const measure = () => {
      const width = host.clientWidth || window.innerWidth;
      setAvailableWidth(width - (rail?.offsetWidth ?? 0));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(host);
    if (rail) observer?.observe(rail);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [mobile, tablet]);
  const maxHistoryWidth = Math.min(
    HISTORY_WIDTH_MAX,
    Math.max(HISTORY_WIDTH_MIN, availableWidth - HISTORY_WIDTH_MAIN_RESERVE)
  );
  const defaultHistoryWidth = Math.min(
    HISTORY_WIDTH_PREFERRED_CAP,
    Math.max(
      navigation ? HISTORY_WIDTH_FLOOR_UNIFIED : HISTORY_WIDTH_FLOOR_SESSION,
      Math.round(availableWidth * HISTORY_WIDTH_RATIO)
    )
  );
  // A smaller window can constrain the column without replacing the reader's preference.
  const historyWidth = Math.min(maxHistoryWidth, customHistoryWidth ?? defaultHistoryWidth);
  const applyHistoryWidth = useCallback(
    (value: number) => {
      const next = Math.round(Math.min(maxHistoryWidth, Math.max(HISTORY_WIDTH_MIN, value)));
      setCustomHistoryWidth(next);
      try {
        localStorage.setItem(HISTORY_WIDTH_KEY, String(next));
      } catch {
        // Private mode and disabled storage still keep the width for this visit.
      }
    },
    [maxHistoryWidth]
  );
  const resetHistoryWidth = useCallback(() => {
    setCustomHistoryWidth(null);
    try {
      localStorage.removeItem(HISTORY_WIDTH_KEY);
    } catch {
      // The automatic width still applies for this visit.
    }
  }, []);
  const home = Boolean(navigation) && isDesktopHome(location);
  const mobileHome = mobile && home;
  const navigationSearch = mobileHome
    ? homeDeviceParams(location.search, '').toString()
    : location.search;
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
  const hasHomeDraft = useRef(false);
  const reportHomeDraft = useCallback((hasDraft: boolean) => {
    hasHomeDraft.current = hasDraft;
  }, []);
  const [confirmFresh, setConfirmFresh] = useState<string>();
  const draftOwner = JSON.stringify([authSubjectId(user), user?.tenantId, location.key]);
  const openNewSession = useCallback(
    (confirmed = false) => {
      if (status === 'unauthenticated') {
        if (mobile) closeHistory();
        requestLogin('manual');
        return;
      }
      if (mobile && navigation && hasHomeDraft.current && !confirmed) {
        setConfirmFresh(draftOwner);
        return;
      }
      if (navigationGuard.current && !navigationGuard.current()) return;
      if (mobile) closeHistory();
      navigate(
        navigation ? '/' : '/session',
        navigation ? { state: { newConversation: true } } : undefined
      );
    },
    [mobile, closeHistory, navigate, navigation, draftOwner, status, requestLogin]
  );
  useEffect(() => {
    if (desktopWindow?.foreground === false || !historyColumnAvailable) return;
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
  }, [desktopWindow?.foreground, historyColumnAvailable, navigation, openNewSession]);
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
  // The desktop history column coexists with the workspace panel: the sidebar
  // only moves when the reader toggles it (conversation-header button or the
  // unified rail), never because workspace tabs opened or closed.
  useEffect(() => {
    if (mobile) closeHistory();
  }, [location.pathname, navigationSearch, mobile, closeHistory]);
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
  const navigationOwned = Boolean(navigation);
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const catalog = useProjectsCatalog(
    (historyVisited || (mobile && historyVisible)) && status === 'authenticated'
  );
  const [cursor, setCursor] = useState<string>();
  const [loadingPage, setLoadingPage] = useState<'first' | 'next' | undefined>(
    status === 'authenticated' && historyAvailable ? 'first' : undefined
  );
  const loading = loadingPage !== undefined;
  const [failedPage, setFailedPage] = useState<'first' | 'next'>();
  const error = failedPage === 'first' ? interfaceCopy('历史记录读取失败') : undefined;
  const [historyRetry, setHistoryRetry] = useState(0);
  const [reload, setReload] = useState(0);
  const historyRequest = useRef(0);
  const historyPages = useRef(0);
  const pendingExpansion = useRef(false);
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const [loadedIdentity, setLoadedIdentity] = useState(identity);
  useEffect(() => {
    setSessions([]);
    setCursor(undefined);
    setFailedPage(undefined);
    historyPages.current = 0;
    pendingExpansion.current = false;
  }, [identity, status]);

  const readHistory = useCallback(
    async (from?: string) => {
      const request = ++historyRequest.current;
      if (from) {
        pendingExpansion.current = true;
        setLoadingPage('next');
      } else if (!historyPages.current) setLoadingPage('first');
      setFailedPage(undefined);
      let next = from;
      try {
        if (!from) {
          const refreshed = new Map<string, SessionSummary>();
          const depth = Math.max(1, historyPages.current);
          let pages = 0;
          do {
            const page = await listSessions({
              limit: 50,
              historyOnly: true,
              ...(next ? { cursor: next } : {})
            });
            if (request !== historyRequest.current) return;
            for (const session of page.sessions) refreshed.set(session.id, session);
            next = page.nextCursor;
            pages++;
          } while (next && pages < depth);
          setSessions([...refreshed.values()]);
          setCursor(next);
          setLoadedIdentity(identity);
          historyPages.current = pages;
        }
        // A refresh superseding "show more" must continue from its own fresh cursor.
        if (!pendingExpansion.current || !next) return;
        const page = await listSessions({ limit: 50, cursor: next, historyOnly: true });
        if (request !== historyRequest.current) return;
        historyPages.current++;
        setSessions((current) => [
          ...current,
          ...page.sessions.filter((row) => !current.some((item) => item.id === row.id))
        ]);
        setCursor(page.nextCursor);
      } catch (cause) {
        if (request !== historyRequest.current) return;
        const discard = cause instanceof ApiError && !canRetainQueryData(cause);
        if (discard) {
          setSessions([]);
          setCursor(undefined);
          historyPages.current = 0;
        }
        setFailedPage(!discard && pendingExpansion.current ? 'next' : 'first');
      } finally {
        if (request === historyRequest.current) {
          pendingExpansion.current = false;
          setLoadingPage(undefined);
        }
      }
    },
    [identity]
  );
  useEffect(() => {
    if (status !== 'authenticated' || !historyColumnAvailable) return;
    void readHistory();
    return () => {
      historyRequest.current += 1;
    };
  }, [activeId, identity, status, reload, historyRetry, historyColumnAvailable, readHistory]);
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
    return pollWhileVisible(() => setReload((value) => value + 1), 15_000);
  }, [status, historyVisible, mobileHome, awaitingTitle, identity]);
  function loadMore() {
    if (cursor && !loading) return readHistory(cursor);
  }
  function retryHistory() {
    setLoadingPage('first');
    setHistoryRetry((value) => value + 1);
  }
  // Recent = standalone, non-project conversations only, newest first (the
  // server already orders by updated_at descending). Scheduled runs keep their
  // own section below.
  const visible = useMemo(
    () =>
      loadedIdentity === identity
        ? sessions.filter((entry) => !entry.projectId && !entry.scheduledTask)
        : [],
    [sessions, identity, loadedIdentity]
  );
  const scheduled = useMemo(
    () =>
      loadedIdentity === identity
        ? sessions.filter((entry) => entry.scheduledTask && !entry.projectId)
        : [],
    [loadedIdentity, identity, sessions]
  );
  const beforeNavigate = useCallback(() => {
    if (navigationGuard.current && !navigationGuard.current()) return false;
    if (mobile) closeHistory();
    return true;
  }, [mobile, closeHistory]);
  const context = useMemo<SessionLayoutContext>(
    () => ({
      setProjectFilesOpener,
      openProjectFiles: (id, name) => {
        if (hostCapability('mobileRuntime')) {
          if (beforeNavigate()) navigate(projectManagementHref(id) + '&tab=files');
          return;
        }
        projectFilesOpener.current?.(id, name);
        if (mobile) closeHistory();
      },
      refreshHistory: () => setReload((value) => value + 1),
      setDraftNavigationGuard,
      reportActiveSession,
      activeSession,
      navigationOwned,
      historyOpen: historyVisible,
      historyPanelId,
      toggleHistory: () => (historyVisible ? closeHistory() : openHistory()),
      beforeNavigate
    }),
    [
      historyVisible,
      historyPanelId,
      setDraftNavigationGuard,
      mobile,
      navigationOwned,
      setProjectFilesOpener,
      beforeNavigate,
      navigate,
      closeHistory,
      openHistory
    ]
  );

  const projectNames = useMemo(() => {
    const groups = projectNavigationGroups(catalog.projects);
    return (projectId?: string | null) =>
      projectId
        ? (groups.find((group) => group.members.some((member) => member.id === projectId))?.name ??
          catalog.projects.find((project) => project.id === projectId)?.name)
        : undefined;
  }, [catalog.projects]);
  const historyEntry = (
    entry: SessionSummary,
    { taskName, recent = false }: { taskName?: string; recent?: boolean } = {}
  ) => (
    <li key={entry.id}>
      <SessionProjectMenu
        session={entry}
        alwaysShowActions={recent}
        actionIcon={recent ? <span className="mobile-menu-more" aria-hidden /> : undefined}
      >
        <BrowserActivityRow sessionId={entry.id}>
          <SidebarLink
            recent={recent}
            nested={taskName !== undefined}
            draggable={false}
            to={`/session/${encodeURIComponent(entry.id)}`}
            className="sess-history-entry"
            aria-current={entry.id === activeId ? 'page' : undefined}
            title={sessionTitle(entry)}
            onClick={() => {
              if (mobile) closeHistory();
            }}
          >
            {!recent && taskName === undefined && (
              <NativeAgentBadge
                iconOnly
                fallback={entry.scheduledTask ? 'automation' : 'keeco'}
                source={entry.externalAgent}
              />
            )}
            <SessionHistoryLabel
              session={entry}
              projectName={recent ? undefined : projectNames(entry.projectId)}
              timeOnly={sessionTitle(entry) === taskName}
            />
            <SessionActivityIndicator sessionId={entry.id} />
            {entry.lifecycle === 'archived' ? <small>{interfaceCopy('归档')}</small> : null}
          </SidebarLink>
        </BrowserActivityRow>
      </SessionProjectMenu>
    </li>
  );
  // One flat recent list; the scheduled section follows, collapsed by default.
  const historyList = (
    <>
      {loading && !historyPages.current && !historyCollapsed ? (
        <SidebarLoading label={interfaceCopy('读取中…')} />
      ) : null}
      {error && (!historyCollapsed || scheduled.length > 0) ? (
        <LoadFailure title={error} onRetry={retryHistory} isFetching={loading} />
      ) : null}
      {(!navigation || visible.length > 0 || error) && (
        <>
          <div className="sess-project-heading">
            <h2>
              <SidebarSectionButton
                htmlType="button"
                className="sess-section-toggle"
                aria-expanded={!historyCollapsed}
                aria-controls="session-history-list"
                onClick={() => setHistoryCollapsed((value) => !value)}
              >
                {displayMode === 'recent' ? interfaceCopy('最近会话') : interfaceCopy('独立会话')}
                {historyCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </SidebarSectionButton>
            </h2>
          </div>
          <div id="session-history-list" className="sess-history-list" hidden={historyCollapsed}>
            {groups.map(([label, entries]) => (
              <section className="sess-history-group" key={label}>
                <h2>{label}</h2>
                <ul>{entries.map((entry) => historyEntry(entry))}</ul>
              </section>
            ))}
            {!navigation && !loading && !error && !visible.length ? (
              <StatusNotice as="p" tone="neutral" className="sess-muted">
                {displayMode === 'recent'
                  ? interfaceCopy('暂无会话')
                  : interfaceCopy('暂无独立会话')}
              </StatusNotice>
            ) : null}
          </div>
        </>
      )}
      <div id="session-history-list" className="sess-history-list" hidden={historyCollapsed}>
        <section className="sess-history-group">
          <ul>{visible.map((entry) => historyEntry(entry))}</ul>
        </section>
        {!navigation && !loading && !error && !visible.length ? (
          <StatusNotice as="p" tone="neutral" className="sess-muted">
            {interfaceCopy('暂无会话')}
          </StatusNotice>
        ) : null}
      </div>
      {cursor && !historyCollapsed && failedPage === 'next' ? (
        <LoadFailureScope>
          <LoadFailure title={interfaceCopy('历史记录读取失败')} onRetry={loadMore} />
        </LoadFailureScope>
      ) : cursor && !historyCollapsed && !failedPage ? (
        <SidebarItemButton
          kind="pagination"
          htmlType="button"
          className="sess-text-button sess-history-pagination"
          disabled={loading}
          loading={loadingPage === 'next'}
          onClick={() => void loadMore()}
        >
          {loadingPage === 'next' ? interfaceCopy('正在读取会话…') : interfaceCopy('显示更多会话')}
        </SidebarItemButton>
      ) : null}
      <ScheduledHistory
        id="scheduled-session-list"
        entries={scheduled}
        activeId={activeId}
        renderEntry={(entry, taskName) => historyEntry(entry, { taskName })}
      />
    </>
  );
  const historyContent = (devicePicker = true) => {
    const selectedDevice = devicePicker ? historyDevice : routeDevice;
    const deviceSwitcher =
      devicePicker && status === 'authenticated' ? (
        <MobileHomeDevices
          variant="sidebar"
          localLabel={user?.deviceName}
          selected={historyDevice}
          onSelect={(id) => {
            setHistoryDevice(id);
            if (mobileHome)
              navigate(
                { search: homeDeviceParams(location.search, id).toString() },
                { replace: true, state: location.state }
              );
          }}
        />
      ) : null;
    return (
      <div className="sess-history-content">
        {mobile ? deviceSwitcher : null}
        {devicePicker && (!historyDevice || !navigation) && (
          <div className="sess-history-tools">
            {tablet && navigation ? (
              <ListItemButton
                variant="cell"
                className="tablet-session-search-action"
                onClick={() =>
                  window.dispatchEvent(new CustomEvent('keeco:open-search', { detail: 'sessions' }))
                }
              >
                <span className="tablet-session-search">
                  <strong>{interfaceCopy('本机')}</strong>
                  <span>
                    {interfaceCopy('搜索会话')} <ChevronRight size={16} />
                  </span>
                </span>
              </ListItemButton>
            ) : (
              !historyDevice && (
                <SidebarLink
                  kind="create"
                  to={navigation ? '/' : '/session'}
                  state={navigation ? { newConversation: true } : undefined}
                  className="sess-new-session"
                  onClick={(event) => {
                    if (status === 'unauthenticated') {
                      event.preventDefault();
                      openNewSession();
                    } else if (mobile) closeHistory();
                  }}
                >
                  <Plus size={15} />
                  {interfaceCopy('新会话')}
                </SidebarLink>
              )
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
        <SidebarDirectory
          density={mobile ? 'touch' : navigation ? 'compact' : undefined}
          className="sess-history-scroll"
          aria-busy={!mobile && !historyDevice && sidebarPending ? true : undefined}
        >
          {selectedDevice ? (
            <RemoteSessionNavigation
              showDirectoryError={!devicePicker}
              deviceId={selectedDevice}
              refresh={reload}
              beforeNavigate={() => navigationGuard.current?.() ?? true}
            />
          ) : (
            <SidebarLoadingScope overlay onPendingChange={mobile ? undefined : setSidebarPending}>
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
                  refreshingHistory={loadingPage === 'first' && historyPages.current > 0}
                  reload={reload}
                  beforeNavigate={() => navigationGuard.current?.() ?? true}
                  onOpen={() => {
                    if (mobile) closeHistory();
                  }}
                />
              ) : null}
              {status === 'authenticated' ? historyList : null}
            </SidebarLoadingScope>
          )}
        </SidebarDirectory>
        {mobile ? null : deviceSwitcher}
      </div>
    );
  };

  return (
    <SharedSessionLayout.Provider
      value={{
        ...context,
        requestNewSession: openNewSession,
        reportHomeDraft,
        recentHistory: {
          sessions: loadedIdentity === identity ? sessions : [],
          home: {
            catalog,
            hasMore: Boolean(cursor),
            loadMore,
            moreFailed: failedPage === 'next',
            retry: retryHistory
          },
          loading: loading || (status === 'authenticated' && loadedIdentity !== identity && !error),
          error
        },
        mobileSidebarHistory:
          mobile && historyAvailable && status === 'authenticated'
            ? {
                recent:
                  loadedIdentity === identity && sessions.length ? (
                    <ul className="mobile-menu-recent">
                      {sessions.slice(0, 3).map((entry) => historyEntry(entry, { recent: true }))}
                    </ul>
                  ) : loading ? (
                    <SidebarLoading label={interfaceCopy('读取中…')} />
                  ) : !error ? (
                    <StatusNotice as="p" tone="neutral" className="sess-muted">
                      {interfaceCopy('暂无会话')}
                    </StatusNotice>
                  ) : null,
                all: historyContent(false)
              }
            : undefined
      }}
    >
      {confirmFresh && confirmFresh === draftOwner && (
        <Modal
          open
          title={interfaceCopy('清空草稿并新建会话？')}
          okText={interfaceCopy('清空并新建')}
          okButtonProps={{ danger: true }}
          cancelText={interfaceCopy('取消')}
          onCancel={() => setConfirmFresh(undefined)}
          onOk={() => {
            setConfirmFresh(undefined);
            openNewSession(true);
          }}
        >
          {interfaceCopy('当前首页草稿中的文字和附件将被移除。')}
        </Modal>
      )}
      <BrowserActivityProvider
        key={identity}
        enabled={
          status === 'authenticated' &&
          historyColumnAvailable &&
          !user?.unavailableFeatures?.includes('interactionResources')
        }
      >
        <SessionActivityProvider
          key={identity}
          active={activeSession}
          enabled={status === 'authenticated' && historyColumnAvailable}
        >
          <div
            className={`sess-root${navigation ? ' unified-workspace' : ''}`}
            data-desktop-home={(!mobile && home) || undefined}
            data-desktop-conversation={(!mobile && conversationHeader) || undefined}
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
            {mobile ? (
              <aside
                ref={sidebarRef}
                id={historyPanelId}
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
                hidden={!historyColumnAvailable}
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
                    aria-valuemax={maxHistoryWidth}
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
                              ? HISTORY_WIDTH_FLOOR
                              : event.key === 'End'
                                ? maxHistoryWidth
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
                {historyVisited && historyContent()}
              </SidebarNavigation>
            )}
            <main
              key={identity}
              className="sess-main"
              inert={(mobile && historyVisible) || undefined}
            >
              <MobileShellProvider
                navigation={
                  mobile && navigation
                    ? {
                        open: historyVisible,
                        onToggle: context.toggleHistory,
                        controls: historyPanelId
                      }
                    : undefined
                }
              >
                {mobile && navigation && !mobileHome && !conversationHeader && (
                  <MobileShellTopBar
                    className="mobile-page-header"
                    title={
                      settingsSurface ? (
                        settingsDetail ? (
                          settingsPageTitle(location.pathname, location.search, location.hash)
                        ) : (
                          <span
                            className="mobile-settings-title"
                            data-android={androidPresentation() || undefined}
                          >
                            {interfaceCopy('设置')}
                          </span>
                        )
                      ) : (
                        (workspaceNavEntries.find((entry) =>
                          entry.matches(location.pathname, location.search)
                        )?.label ?? 'KeeCo')
                      )
                    }
                    back={
                      settingsDetail
                        ? {
                            label: interfaceCopy('返回设置'),
                            onBack: () => {
                              if (context.beforeNavigate?.())
                                navigate('/settings', { state: location.state });
                            }
                          }
                        : settingsSurface
                          ? { label: interfaceCopy('关闭设置'), onBack: closeSettings }
                          : undefined
                    }
                    actions={
                      (!settingsSurface || settingsDetail) && (
                        <IconButton
                          htmlType="button"
                          label={interfaceCopy(settingsSurface ? '关闭设置' : '返回首页')}
                          icon={<X size={20} aria-hidden />}
                          onClick={() => {
                            if (settingsSurface) {
                              closeSettings();
                              return;
                            }
                            if (context.beforeNavigate?.()) navigate('/');
                          }}
                        />
                      )
                    }
                  />
                )}
                {children ?? <Outlet context={context} />}
                {mobile && navigation && <MobileShellActionBar />}
              </MobileShellProvider>
            </main>
            {toolPanel}
            {mobile && historyVisible && (
              <Button
                className="mobile-navigation-dismiss"
                aria-hidden="true"
                onClick={closeHistory}
              />
            )}
          </div>
        </SessionActivityProvider>
      </BrowserActivityProvider>
    </SharedSessionLayout.Provider>
  );
}
