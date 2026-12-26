import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { KeeCoLogo, SplitHandle, Tooltip } from '@keeco/components/basic';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
// (Entry definitions live in ./workspaceNavEntries, shared with the phone bar.)
import {
  SidebarItemButton,
  SidebarLink,
  SidebarRailButton
} from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { warmWorkspaceRoute } from '../routes';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { DesktopUpdateButton } from '../components/DesktopUpdateButton';
import { WorkspaceSearch } from '../desktop/WorkspaceSearch';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { workspaceHomeEntry, workspaceNavEntries } from './workspaceNavEntries';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';
import { useWorkspaceActiveMainTab, useWorkspaceMainTabs } from './WorkspaceMainTabs';
import { useKeeHomeSession } from '../session/residentHomeSession';
import { useRunningAgents } from '@keeco/shared/hooks/useRunningAgents';
import { useSessionAttention } from '../desktop/useSessionAttention';
import { useHomeRefresh } from '../desktop/useHomeRefresh';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import { WorkspaceSidebarHistory } from './WorkspaceSessionSidebar';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { PanelLeft, PanelLeftClose, Plus } from 'lucide-react';
import './WorkspaceSidebar.css';

const SIDEBAR_EXPANDED_KEY = 'keeco.workspace-sidebar.expanded';
function readSidebarExpanded(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_EXPANDED_KEY) !== 'false';
  } catch {
    return true;
  }
}
function persistSidebarExpanded(expanded: boolean) {
  try {
    localStorage.setItem(SIDEBAR_EXPANDED_KEY, String(expanded));
  } catch {
    /* Best-effort persistence. */
  }
}

/** Persisted drag width of the unified sidebar (px). Scoped key, unrelated to
    any workspace layout storage; absent = the CSS default clamp. */
const SIDEBAR_WIDTH_KEY = 'keeco.workspace-sidebar.width';
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_RESIZE_STEP = 16;
function readSidebarWidth(): number | undefined {
  try {
    const value = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(value) && value >= SIDEBAR_MIN_WIDTH && value <= SIDEBAR_MAX_WIDTH
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function WorkspaceNavigation({
  surfaces,
  homeActive,
  activateApplication
}: {
  surfaces: { id: string; location: Location }[];
  homeActive: boolean;
  activateApplication: (id: string, fallback: string) => void;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const mobile = useMobileForm();
  const tablet = useTabletForm();
  const updates = usePluginUpdates(!mobile);
  const { status, user } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const { profile: branding } = useBranding();
  const history = useSharedSessionLayout();
  const mainTabs = useWorkspaceMainTabs();
  const keeHomeSessionId = useKeeHomeSession().homeSessionId;
  // The resident agent's activity lights the rail entry: running tasks come
  // from the dashboard's running-agents read, follow-ups awaiting the user
  // from the session-attention read. Both share the homepage's query cache.
  const keeIdentity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const keeDataEnabled = status === 'authenticated';
  useHomeRefresh(keeIdentity, keeDataEnabled, 'running');
  useHomeRefresh(keeIdentity, keeDataEnabled, 'pending');
  const keeRunning = useRunningAgents(keeIdentity, keeDataEnabled);
  const keeAttention = useSessionAttention(keeIdentity, keeDataEnabled);
  const keeRunningCount =
    keeRunning.data?.agents.reduce((total, agent) => total + agent.taskCount, 0) ?? 0;
  const keeAttentionCount =
    keeAttention.data?.pages.reduce((total, page) => total + page.todos.length, 0) ?? 0;
  const keeBusy =
    keeDataEnabled && !keeRunning.isError && !keeAttention.isError
      ? keeRunningCount > 0 || keeAttentionCount > 0
      : false;
  // The brand logo is the home anchor; the entry lists carry surfaces only.
  const sidebarEntries = workspaceNavEntries.filter(({ key }) => key !== workspaceHomeEntry.key);
  // The session window's selected main tab lights its rail entry even when the
  // address carries no deep-link parameter (the rail button's in-place open).
  const activeMainTab = useWorkspaceActiveMainTab();
  const sessionWindowAddress = /^\/session(\/|$)/.test(location.pathname);
  // The rail footer owns the device switcher so the picker and the utility
  // buttons share one bottom row; the session column reads the same value.
  const activeSessionId = location.pathname.startsWith('/session/')
    ? location.pathname.split('/')[2]
    : null;
  const routeDevice =
    new URLSearchParams(location.search).get(activeSessionId ? 'device' : 'homeDevice') ?? '';
  const [historyDevice, setHistoryDevice] = useState(routeDevice);
  useEffect(() => setHistoryDevice(routeDevice), [routeDevice]);
  const deviceSwitcher =
    status === 'authenticated' ? (
      <MobileHomeDevices variant="sidebar" selected={historyDevice} onSelect={setHistoryDevice} />
    ) : null;
  // The rail sidebar absorbs the session column: one bar, expanded by default
  // on the desktop, a pure icon rail when collapsed.
  const [expanded, setExpanded] = useState(readSidebarExpanded);
  const changeExpanded = (next: boolean) => {
    setExpanded(next);
    persistSidebarExpanded(next);
  };
  // Manual width: set by dragging or arrow keys on the seam handle; absent
  // width keeps the responsive CSS clamp as the default.
  const [width, setWidth] = useState<number | undefined>(readSidebarWidth);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const persistWidth = (next: number | undefined) => {
    try {
      if (next === undefined) localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      else localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
    } catch {
      /* Best-effort persistence. */
    }
  };
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { x: event.clientX, width: width ?? defaultWidth() };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setWidth(
      Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, drag.current.width + event.clientX - drag.current.x)
      )
    );
  };
  const onResizeEnd = () => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    setWidth((current) => {
      persistWidth(current);
      return current;
    });
  };
  const defaultWidth = () =>
    Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(window.innerWidth * 0.16)));
  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const base = width ?? defaultWidth();
    let next: number | undefined;
    if (event.key === 'ArrowLeft') next = Math.max(SIDEBAR_MIN_WIDTH, base - SIDEBAR_RESIZE_STEP);
    else if (event.key === 'ArrowRight')
      next = Math.min(SIDEBAR_MAX_WIDTH, base + SIDEBAR_RESIZE_STEP);
    else if (event.key === 'Home') next = SIDEBAR_MIN_WIDTH;
    else if (event.key === 'End') next = SIDEBAR_MAX_WIDTH;
    else if (event.key === 'Escape' && drag.current) {
      drag.current = null;
      setDragging(false);
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
    setWidth(next);
    persistWidth(next);
  };
  const sidebar = history
    ? { id: history.historyPanelId, open: history.historyOpen, toggle: history.toggleHistory }
    : undefined;
  const sidebarFeed = history ? { beforeNavigate: history.beforeNavigate } : undefined;
  const searchLabel = interfaceCopy('搜索全部内容');
  const [searchCategory, setSearchCategory] = useState<'all' | 'sessions' | 'capabilities'>();
  const searchOpen = searchCategory !== undefined;
  // Conversation views host the utility buttons in the session top bar.
  const conversationSurface = /^\/session(\/|$)/.test(location.pathname);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      )
        return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchCategory('all');
      }
    };
    document.addEventListener('keydown', shortcut);
    const openSearch = (event: Event) => {
      const category = event instanceof CustomEvent ? event.detail : undefined;
      setSearchCategory(category === 'sessions' || category === 'capabilities' ? category : 'all');
    };
    window.addEventListener('keeco:open-search', openSearch);
    return () => {
      document.removeEventListener('keydown', shortcut);
      window.removeEventListener('keeco:open-search', openSearch);
    };
  }, []);

  if (mobile)
    return (
      <>
        {/* The phone replaces the left rail with the bottom bar; the same
            session history panel, retained surfaces and activation authority
            stay in charge. */}
        <WorkspaceMobileNav
          tablet={tablet}
          tabletSidebar={sidebar}
          entries={workspaceNavEntries}
          surfaces={surfaces}
          activateApplication={activateApplication}
        />
        <WorkspaceSearch
          open={searchOpen}
          initialCategory={searchCategory}
          signedIn={status === 'authenticated'}
          onClose={() => setSearchCategory(undefined)}
          beforeNavigate={history?.beforeNavigate}
          onLogin={() => {
            setSearchCategory(undefined);
            requestLogin('manual');
          }}
        />
      </>
    );

  // The session window's main tabs (market, project details) render only on a
  // session page; the agenda page keeps its own surface without a tab strip.
  const sessionPageSurface = [...surfaces]
    .reverse()
    .find(
      (item) => item.id === 'session' && /^\/session(?:\/[^/]+)?$/.test(item.location.pathname)
    );

  const renderCapabilityEntry = (expandedEntry: boolean) => {
    const entry = workspaceNavEntries.find(({ key }) => key === 'capabilities')!;
    const retained = [...surfaces]
      .reverse()
      .find((item) => entry.matches(item.location.pathname, item.location.search));
    const active =
      entry.matches(location.pathname, location.search) ||
      (sessionWindowAddress && activeMainTab === 'market');
    return (
      <WorkspaceCapabilityMenu
        key={entry.key}
        active={active}
        expanded={expandedEntry}
        to={retained?.location ?? entry.href}
        state={retained?.location.state}
        updateCount={updates.data?.packageKeys.length ?? 0}
        // The market main tab lives in the session window's tab strip; from
        // another surface the session page comes forward first. Retired
        // market routes lose their session identity, so a retained surface
        // only counts when it carries a real session page.
        onOpenSession={
          sessionPageSurface &&
          sessionPageSurface.location.pathname === location.pathname &&
          sessionPageSurface.location.search === location.search
            ? undefined
            : () =>
                sessionPageSurface
                  ? activateApplication('session', sessionPageSurface.location.pathname)
                  : navigate('/session')
        }
      />
    );
  };

  // The materials main tab lives in the session window's tab strip, the same
  // way the market main tab does: the rail entry opens it (bringing the
  // session window forward when needed) instead of steering to the retired
  // /files surface with its second sidebar.
  const openSessionForMainTab =
    sessionPageSurface &&
    sessionPageSurface.location.pathname === location.pathname &&
    sessionPageSurface.location.search === location.search
      ? undefined
      : () =>
          sessionPageSurface
            ? activateApplication('session', sessionPageSurface.location.pathname)
            : navigate('/session');
  const renderMaterialsEntry = (expandedEntry: boolean) => {
    const entry = workspaceNavEntries.find(({ key }) => key === 'resources')!;
    const active =
      entry.matches(location.pathname, location.search) ||
      (sessionWindowAddress && activeMainTab === 'materials');
    if (!mainTabs)
      return (
        <Tooltip key={entry.key} {...workspaceRailTooltipProps} title={entry.title}>
          <SidebarLink
            kind={expandedEntry ? 'entry' : 'rail'}
            className={expandedEntry ? 'workspace-sidebar-entry' : undefined}
            to={entry.href}
            aria-label={expandedEntry ? undefined : entry.title}
            aria-current={active ? 'page' : undefined}
          >
            <NavigationIcon name={entry.icon} active={active} />
            {expandedEntry && <span>{entry.title}</span>}
          </SidebarLink>
        </Tooltip>
      );
    const open = () => {
      mainTabs.openMaterials();
      openSessionForMainTab?.();
    };
    const icon = <NavigationIcon name={entry.icon} active={active} />;
    return expandedEntry ? (
      <SidebarItemButton
        key={entry.key}
        kind="disclosure"
        className="workspace-sidebar-entry workspace-sidebar-entry-button"
        aria-current={active ? 'page' : undefined}
        onClick={open}
      >
        {icon}
        <span>{entry.title}</span>
      </SidebarItemButton>
    ) : (
      <Tooltip key={entry.key} {...workspaceRailTooltipProps} title={entry.title}>
        <SidebarRailButton
          aria-label={entry.title}
          aria-current={active ? 'page' : undefined}
          onClick={open}
        >
          {icon}
        </SidebarRailButton>
      </Tooltip>
    );
  };

  // The KeeBot main tab lives in the session window's tab strip the same way
  // the materials and market main tabs do: the rail entry opens it (总览 by
  // default) and brings the session window forward when needed.
  const renderKeeEntry = (expandedEntry: boolean) => {
    const entry = workspaceNavEntries.find(({ key }) => key === 'kee')!;
    const active =
      entry.matches(location.pathname, location.search) ||
      (sessionWindowAddress && activeMainTab === 'kee');
    if (!mainTabs)
      return (
        <Tooltip key={entry.key} {...workspaceRailTooltipProps} title={entry.title}>
          <SidebarLink
            kind={expandedEntry ? 'entry' : 'rail'}
            className={expandedEntry ? 'workspace-sidebar-entry' : undefined}
            to={entry.href}
            aria-label={expandedEntry ? undefined : entry.title}
            aria-current={active ? 'page' : undefined}
          >
            <NavigationIcon name={entry.icon} active={active} />
            {expandedEntry && <span>{entry.title}</span>}
          </SidebarLink>
        </Tooltip>
      );
    const open = () => {
      // The KeeBot main tab is resident to the home session window: the entry
      // brings the session window there and the tab opens with it. Without a
      // bound resident agent there is no home session to enter.
      const homeSessionId = keeHomeSessionId;
      if (!homeSessionId) return;
      if (location.pathname !== '/session/' + homeSessionId) navigate('/session/' + homeSessionId);
      mainTabs.openKee('overview');
    };
    // The rail entry doubles as the resident agent's activity light: a 6px
    // brand dot on the icon while a run is in flight or a follow-up waits.
    const icon = (
      <span className="workspace-kee-rail-icon">
        <NavigationIcon name={entry.icon} active={active} />
        {keeBusy && (
          <span
            className="workspace-kee-rail-activity"
            role="status"
            title={interfaceCopy('KeeBot 有活动任务')}
            aria-label={interfaceCopy('KeeBot 有活动任务')}
          />
        )}
      </span>
    );
    return expandedEntry ? (
      <SidebarItemButton
        key={entry.key}
        kind="disclosure"
        className="workspace-sidebar-entry workspace-sidebar-entry-button"
        aria-current={active ? 'page' : undefined}
        onClick={open}
      >
        {icon}
        <span>{entry.title}</span>
      </SidebarItemButton>
    ) : (
      <Tooltip key={entry.key} {...workspaceRailTooltipProps} title={entry.title}>
        <SidebarRailButton
          aria-label={entry.title}
          aria-current={active ? 'page' : undefined}
          onClick={open}
        >
          {icon}
        </SidebarRailButton>
      </Tooltip>
    );
  };

  return (
    <>
      <nav
        className={`workspace-sidebar${expanded ? '' : ' is-collapsed'}${dragging ? ' is-resizing' : ''}`}
        aria-label={interfaceCopy('主导航')}
        data-expanded={expanded || undefined}
        style={
          expanded && width !== undefined
            ? ({ '--workspace-sidebar-width': `${width}px` } as CSSProperties)
            : undefined
        }
      >
        <div className="workspace-sidebar-brand">
          {expanded ? (
            <>
              <Link
                to="/"
                className="workspace-sidebar-logo"
                aria-label={interfaceCopy('返回主页')}
                aria-current={homeActive ? 'page' : undefined}
              >
                {/* The lockup follows the theme through the paired dark
                    asset, the same way the app sidebar does. */}
                <img
                  className="workspace-sidebar-lockup workspace-sidebar-lockup-light"
                  src={resolveBrandingAsset(branding, 'logo')}
                  alt={branding.productName}
                  draggable={false}
                />
                <img
                  className="workspace-sidebar-lockup workspace-sidebar-lockup-dark"
                  src={resolveBrandingAsset(branding, 'logo_dark')}
                  alt=""
                  draggable={false}
                />
              </Link>
              <SidebarRailButton
                className="workspace-sidebar-toggle"
                aria-label={interfaceCopy('收起导航')}
                aria-expanded={true}
                onClick={() => changeExpanded(false)}
              >
                <PanelLeftClose size={16} />
              </SidebarRailButton>
            </>
          ) : (
            /* Collapsed: the logo itself is the only expansion entry; hover
               and keyboard focus both reveal the expand glyph on it. */
            <SidebarItemButton
              kind="disclosure"
              className="workspace-sidebar-logo workspace-sidebar-expand"
              aria-label={interfaceCopy('展开导航')}
              aria-expanded={false}
              onClick={() => changeExpanded(true)}
            >
              {/* The bundled mark inverts with the theme; a customized
                  logo_mark keeps its own asset. */}
              {branding.assets.logo_mark ? (
                <img
                  className="workspace-sidebar-mark"
                  src={resolveBrandingAsset(branding, 'logo_mark')}
                  alt=""
                  draggable={false}
                />
              ) : (
                <KeeCoLogo className="workspace-sidebar-mark" draggable={false} />
              )}
              <PanelLeft size={16} className="workspace-sidebar-expand-glyph" aria-hidden />
            </SidebarItemButton>
          )}
        </div>
        {expanded ? (
          <SidebarLink
            kind="create"
            className="workspace-sidebar-new-session"
            to="/"
            state={{ newConversation: true }}
            onClick={(event) => {
              if (history?.beforeNavigate && !history.beforeNavigate()) event.preventDefault();
            }}
          >
            <Plus size={16} />
            {interfaceCopy('新会话')}
          </SidebarLink>
        ) : (
          <Tooltip {...workspaceRailTooltipProps} title={interfaceCopy('新会话')}>
            <SidebarLink
              kind="rail"
              className="workspace-sidebar-new-session workspace-sidebar-new-session-rail"
              to="/"
              state={{ newConversation: true }}
              aria-label={interfaceCopy('新会话')}
              onClick={(event) => {
                if (history?.beforeNavigate && !history.beforeNavigate()) event.preventDefault();
              }}
            >
              <Plus size={16} />
            </SidebarLink>
          </Tooltip>
        )}
        <div className="workspace-rail-primary">
          {expanded ? (
            <>
              {sidebarEntries.map(({ key, title, href, icon, matches }) => {
                if (key === 'capabilities') return renderCapabilityEntry(true);
                if (key === 'resources') return renderMaterialsEntry(true);
                if (key === 'kee') return renderKeeEntry(true);
                const retained = [...surfaces]
                  .reverse()
                  .find((item) => matches(item.location.pathname, item.location.search));
                const active = matches(location.pathname, location.search);
                return (
                  <SidebarLink
                    key={key}
                    kind="entry"
                    className="workspace-sidebar-entry"
                    to={retained?.location ?? href}
                    state={retained?.location.state}
                    aria-current={active ? 'page' : undefined}
                    onMouseEnter={() => warmWorkspaceRoute(href)}
                    onFocus={() => warmWorkspaceRoute(href)}
                  >
                    <NavigationIcon name={icon} active={active} />
                    <span>{title}</span>
                  </SidebarLink>
                );
              })}
            </>
          ) : (
            <>
              {sidebarEntries.map(({ key, title, href, icon, matches }) => {
                const retained = [...surfaces]
                  .reverse()
                  .find((item) => matches(item.location.pathname, item.location.search));
                const active = matches(location.pathname, location.search);
                if (key === 'capabilities') return renderCapabilityEntry(false);
                if (key === 'resources') return renderMaterialsEntry(false);
                if (key === 'kee') return renderKeeEntry(false);
                return (
                  <Tooltip key={key} {...workspaceRailTooltipProps} title={title}>
                    <SidebarLink
                      kind="rail"
                      to={retained?.location ?? href}
                      state={retained?.location.state}
                      aria-label={title}
                      aria-current={active ? 'page' : undefined}
                      onMouseEnter={() => warmWorkspaceRoute(href)}
                      onFocus={() => warmWorkspaceRoute(href)}
                    >
                      <NavigationIcon name={icon} active={active} />
                    </SidebarLink>
                  </Tooltip>
                );
              })}
            </>
          )}
        </div>
        <div className="workspace-sidebar-history">
          {/* The session column stays mounted across collapse so its reads
              and scroll survive; the collapsed rail only hides it. */}
          {sidebarFeed ? (
            <WorkspaceSidebarHistory
              unified
              hidden={!expanded}
              beforeNavigate={sidebarFeed.beforeNavigate}
              device={historyDevice}
              onDeviceChange={setHistoryDevice}
            />
          ) : null}
        </div>
        <div className="workspace-rail-utilities">
          <DesktopUpdateButton collapsed={!expanded} />
          {/* In a conversation the top bar carries the search and application
              menu; other surfaces keep them here, expanded or collapsed. */}
          {expanded && deviceSwitcher}
          {!conversationSurface && (
            <>
              <Tooltip {...workspaceRailTooltipProps} title={searchOpen ? undefined : searchLabel}>
                <SidebarRailButton
                  aria-label={searchLabel}
                  aria-haspopup="dialog"
                  aria-expanded={searchOpen}
                  onClick={() => setSearchCategory('all')}
                >
                  <NavigationIcon name="search" active={searchOpen} />
                </SidebarRailButton>
              </Tooltip>
              <WorkspaceAccountMenu rail />
            </>
          )}
        </div>
        {expanded && (
          <SplitHandle
            edge="right"
            active={dragging}
            aria-label={interfaceCopy('调整导航宽度')}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={width ?? defaultWidth()}
            title={interfaceCopy('拖动调整宽度；双击恢复默认')}
            onPointerDown={onResizeStart}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeEnd}
            onPointerCancel={onResizeEnd}
            onLostPointerCapture={onResizeEnd}
            onKeyDown={onResizeKeyDown}
            onDoubleClick={() => {
              drag.current = null;
              setDragging(false);
              setWidth(undefined);
              persistWidth(undefined);
            }}
          />
        )}
      </nav>
      <WorkspaceSearch
        open={searchOpen}
        initialCategory={searchCategory}
        signedIn={status === 'authenticated'}
        onClose={() => setSearchCategory(undefined)}
        beforeNavigate={history?.beforeNavigate}
        onLogin={() => {
          setSearchCategory(undefined);
          requestLogin('manual');
        }}
      />
    </>
  );
}
