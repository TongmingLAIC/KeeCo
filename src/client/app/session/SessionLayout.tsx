import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { BrowserActivityProvider } from './BrowserActivityIndicator';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic';
import { RemoteSessionNavigation } from './RemoteSessionNavigation';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { HomeStartupSkeleton } from '../desktop/HomeStartupSkeleton';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  SidebarLink,
  SidebarIconButton,
  SidebarNavigation
} from '@keeco/components/advanced/SidebarNavigation';
import { useNativeOverlayBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { isDesktopHome } from '../desktop/isDesktopHome';
import { isSettingsManagedPath, settingsPageTitle } from '../settings/settingsNavigation';
import '../workspace/MobileNavigation.css';
/**
 * 统一 Session — layout shell: the workspace sidebar (the rail with the
 * session column absorbed) and the session surface. The application host
 * retains one sidebar; nested session routes reuse its context. History and
 * conversation share the same Session authority.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ChevronRight, Plus, X } from 'lucide-react';
import { NavigationMenuIcon } from '@keeco/components/basic/NavigationMenuIcon';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { hasOwnedRouteBack, useNativeRouteBackClaim } from '../../shared/hooks/useNativeBackIntent';
import './session.css';
import {
  SessionActivityProvider,
  type ActiveSessionActivity
} from './SessionActivityIndicator';
import { WorkspaceSidebarHistory } from '../workspace/WorkspaceSessionSidebar';
import type { SessionSummary } from './types';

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
    if (normalized === '' || normalized === 'true') return true;
    if (normalized === 'plaintext-only') return true;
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
  /** True when the host rail owns the sidebar (unified workspace): the
      conversation header's own navigation toggle would be a no-op there. */
  navigationOwned?: boolean;
  reportHomeStartupPending?: ((pending: boolean | undefined) => void) | undefined;
  toggleHistory: () => void;
  beforeNavigate?: () => boolean;
  historyOpen: boolean;
  historyPanelId: string;
  refreshHistory: () => void;
  setDraftNavigationGuard?: (guard: (() => boolean) | undefined) => void;
  reportActiveSession?: (session: ActiveSessionActivity | null) => void;
  /** The mounted session's activity, for the sidebar's active project row. */
  activeSession?: ActiveSessionActivity | null;
  /** Startup skeleton gate and feeds for the sidebar's first reads (desktop). */
  homeStartupVisible?: boolean;
  setSidebarPending?: (pending: boolean) => void;
  setHistoryFetchPending?: (pending: boolean) => void;
}

const SharedSessionLayout = createContext<SessionLayoutContext | undefined>(undefined);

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
}

/** Nested session routes reuse the host's sidebar rather than mount a second one. */
export default function SessionLayout(props: SessionLayoutProps) {
  useInterfaceLanguage();
  const mobile = useCompactViewport();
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
        visible={mobile ? props.historyAvailable : true}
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
  historyPersistent = false,
  routeBackRefusal
}: SessionLayoutProps) {
  useInterfaceLanguage();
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
  // The desktop rail sidebar (with the session column absorbed) is resident on
  // every application surface; compact viewports keep the drawer semantics.
  const historyColumnAvailable = mobile
    ? historyAvailable
    : historyAvailable || historyPersistent;
  const { user, status } = useAuth();
  const desktopWindow = useDesktopWindow();
  const activeId = location.pathname.startsWith('/session/')
    ? location.pathname.split('/')[2]
    : null;
  const routeDevice =
    new URLSearchParams(location.search).get(activeId ? 'device' : 'homeDevice') ?? '';
  const [historyDevice, setHistoryDevice] = useState(routeDevice);
  useEffect(() => setHistoryDevice(routeDevice), [routeDevice]);
  const [historyOpen, setHistoryOpen] = useState(() => !mobile);
  const historyPanelId = useId();
  const historyVisible = (mobile || historyColumnAvailable) && historyOpen;
  const [sidebarPending, setSidebarPending] = useState(false);
  const [historyFetchPending, setHistoryFetchPending] = useState(false);
  const [homePending, setHomePending] = useState<boolean>();
  const homeRoute = Boolean(navigation) && isDesktopHome(location);
  // The startup overlay belongs to the first home opening. Later updates are local.
  const [homeStartupComplete, setHomeStartupComplete] = useState(!homeRoute);
  const initialSidebarPending =
    !mobile &&
    historyVisible &&
    !historyDevice &&
    (sidebarPending || (status === 'authenticated' && historyFetchPending));
  const homeStarting = homeRoute && !homeStartupComplete;
  const homeStartupVisible =
    homeStarting && homePending !== undefined && (homePending || initialSidebarPending);
  useLayoutEffect(() => {
    if (!homeRoute || (homePending === false && !initialSidebarPending)) {
      setHomeStartupComplete(true);
    }
  }, [homeRoute, homePending, initialSidebarPending]);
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
  const sidebarRef = useRef<HTMLElement>(null);
  const historyColumnRef = useRef<HTMLElement>(null);
  const historyReturnFocus = useRef<HTMLElement | null>(null);
  const closeHistory = useCallback(() => {
    // Leave the subtree before React marks it hidden. Restore the opener after
    // the mobile content's inert state is removed by the existing effect cleanup.
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      (sidebarRef.current?.contains(focused) || historyColumnRef.current?.contains(focused))
    )
      focused.blur();
    setHistoryOpen(false);
  }, []);
  const openHistory = useCallback(() => {
    historyReturnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setHistoryOpen(true);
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
  // The sidebar only moves when the reader toggles it (conversation-header
  // button or the mobile drawer), never because workspace tabs opened or closed.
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
  const [activeSession, reportActiveSession] = useState<ActiveSessionActivity | null>(null);
  // A stable primitive: the rail element identity changes every host render,
  // but whether the host supplies one does not.
  const navigationOwned = Boolean(navigation);
  const closeSettings = () => {
    if (context.beforeNavigate?.()) return;
    navigate(
      typeof settingsReturnTo === 'string' &&
        settingsReturnTo.startsWith('/') &&
        !settingsReturnTo.startsWith('//') &&
        !isSettingsManagedPath(settingsReturnTo.split('?')[0])
        ? settingsReturnTo
        : lastContentLocation.current
    );
  };

  const context = useMemo<SessionLayoutContext>(
    () => ({
      setProjectFilesOpener,
      openProjectFiles: (id, name) => {
        projectFilesOpener.current?.(id, name);
        if (mobile) closeHistory();
      },
      refreshHistory: () => {
        // The sidebar owns the reads now; it reloads on the same events its
        // own listeners already handle.
        window.dispatchEvent(new Event('keeco-session-metadata-changed'));
      },
      setDraftNavigationGuard,
      reportActiveSession,
      activeSession,
      mobileSidebarHistory:
        mobile && historyAvailable ? (
          <WorkspaceSidebarHistory mobile unified onClose={closeHistory} />
        ) : undefined,
      navigationOwned: navigationOwned,

      reportHomeStartupPending: homeStarting ? setHomePending : undefined,
      homeStartupVisible,
      setSidebarPending,
      setHistoryFetchPending,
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
      navigationOwned,
      setProjectFilesOpener,
      closeHistory,
      openHistory,
      activeSession,
      homeStarting,
      homeStartupVisible
    ]
  );

  return (
    <SharedSessionLayout.Provider value={context}>
      <BrowserActivityProvider
        key={`${user?.tenantId}:${user?.id}`}
        enabled={
          status === 'authenticated' &&
          historyColumnAvailable &&
          !user?.unavailableFeatures?.includes('interactionResources')
        }
      >
        <SessionActivityProvider
          key={`${user?.tenantId}:${user?.id}`}
          active={activeSession}
          enabled={status === 'authenticated' && historyColumnAvailable}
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
                    <WorkspaceSidebarHistory
                      mobile
                      available={historyAvailable}
                      unified={Boolean(navigation)}
                      onClose={closeHistory}
                      beforeNavigate={() => navigationGuard.current?.() ?? true}
                    />
                  </nav>
                )}
              </aside>
            ) : navigation ? (
              /* The rail sidebar is the whole left bar: the workspace host
                 supplies it with the session column already absorbed. */
              navigation
            ) : (
              /* Standalone session layouts keep their own history column. */
              <SidebarNavigation
                ref={historyColumnRef}
                id={historyPanelId}
                className="sess-history sess-history-column"
                aria-label={interfaceCopy('会话历史')}
                aria-hidden={!historyVisible}
                inert={!historyVisible}
                hidden={!historyVisible}
              >
                <WorkspaceSidebarHistory
                  showTools
                  available={historyAvailable}
                  onClose={closeHistory}
                  beforeNavigate={() => navigationGuard.current?.() ?? true}
                  homeStartupVisible={homeStartupVisible}
                  onSidebarPendingChange={setSidebarPending}
                  onFetchPendingChange={setHistoryFetchPending}
                />
              </SidebarNavigation>
            )}
            <main
              key={`${user?.tenantId}:${user?.id}`}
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
            <HomeStartupSkeleton compact={mobile} subjectId={authSubjectId(user)} />
          )}
        </SessionActivityProvider>
      </BrowserActivityProvider>
    </SharedSessionLayout.Provider>
  );
}
