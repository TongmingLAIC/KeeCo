import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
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
import { Tooltip } from '@keeco/components/basic';
// (Entry definitions live in ./workspaceNavEntries, shared with the phone bar.)
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { WorkspaceSidebarHistory } from './WorkspaceSessionSidebar';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { WorkspaceSearch } from '../desktop/WorkspaceSearch';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { WorkspacePluginSlot } from './WorkspacePluginSlot';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { workspaceHomeEntry, workspaceNavEntries } from './workspaceNavEntries';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';
import './WorkspacePanels.css';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';

const railEntries = workspaceNavEntries.filter((entry) => entry.key !== workspaceHomeEntry.key);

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
  const mobile = useMobileForm();
  const tablet = useTabletForm();
  const entries = workspaceNavEntries.filter(
    ({ key }) =>
      (key !== 'kee' || hostCapability('keeApplication')) &&
      (key !== 'automation' || hostCapability('automationTasks'))
  );
  // The rail can display the cached badge without starting a background catalog poll.
  const updates = usePluginUpdates(false);
  const { status, user } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const history = useSharedSessionLayout();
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
    else if (event.key === 'ArrowRight') next = Math.min(SIDEBAR_MAX_WIDTH, base + SIDEBAR_RESIZE_STEP);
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
  const sidebarToggleLabel = interfaceCopy(sidebar?.open ? '收起会话侧栏' : '展开会话侧栏');
  const searchLabel = interfaceCopy('搜索全部内容');
  const [searchCategory, setSearchCategory] = useState<'all' | 'sessions' | 'capabilities'>();
  const searchOpen = searchCategory !== undefined;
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

  if (mobile || tablet)
    return (
      <>
        <WorkspaceMobileNav
          tablet={tablet}
          tabletSidebar={sidebar}
          entries={entries}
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
                <img
                  className="workspace-sidebar-lockup"
                  src={resolveBrandingAsset(branding, 'logo', '/logo.svg')}
                  alt={branding.productName}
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
            <button
              type="button"
              className="workspace-sidebar-logo workspace-sidebar-expand"
              aria-label={interfaceCopy('展开导航')}
              aria-expanded={false}
              onClick={() => changeExpanded(true)}
            >
              <img
                className="workspace-sidebar-mark"
                src={resolveBrandingAsset(branding, 'logo_mark', '/keeco.png')}
                alt=""
                draggable={false}
              />
              <PanelLeft size={16} className="workspace-sidebar-expand-glyph" aria-hidden />
            </button>
          )}
        </div>
        {expanded && (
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
        )}
        <div className="workspace-rail-primary">
          <div className="workspace-rail-sidebar-slot">
            {sidebar ? (
              <Tooltip {...workspaceRailTooltipProps} title={sidebarToggleLabel}>
                <SidebarRailButton
                  aria-label={sidebarToggleLabel}
                  aria-controls={sidebar.id}
                  aria-expanded={sidebar.open}
                  onClick={sidebar.toggle}
                >
                  <NavigationIcon name="workspace-sidebar" active={!sidebar.open} />
                </SidebarRailButton>
              </Tooltip>
            ) : (
              <NavigationIcon name="workspace-sidebar" />
            )}
          </div>
          <Tooltip {...workspaceRailTooltipProps} title={workspaceHomeEntry.title}>
            <SidebarLink
              kind="rail"
              to={workspaceHomeEntry.href}
              aria-label={workspaceHomeEntry.title}
              aria-current={homeActive ? 'page' : undefined}
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey &&
                  history?.beforeNavigate?.() === false
                )
                  event.preventDefault();
              }}
            >
              <NavigationIcon name="home" active={homeActive} />
            </SidebarLink>
          </Tooltip>
          {entries
            .filter(({ key }) => key !== workspaceHomeEntry.key)
            .map(({ key, title, href, icon, matches }) => {
              const retained = [...surfaces]
                .reverse()
                .find((item) => matches(item.location.pathname, item.location.search));
              const active = matches(location.pathname, location.search);
              if (key === 'capabilities')
                return (
                  <WorkspaceCapabilityMenu
                    key={key}
                    active={active}
                    to={retained?.location ?? href}
                    state={retained?.location.state}
                    updateCount={updates.data?.packageKeys.length ?? 0}
                  />
                );
              return (
                <Tooltip key={key} {...workspaceRailTooltipProps} title={title}>
                  <SidebarLink
                    kind="rail"
                    to={retained?.location ?? href}
                    state={retained?.location.state}
                    aria-label={title}
                    aria-current={active ? 'page' : undefined}
                  >
                    <NavigationIcon name={icon} active={active} />
                  </SidebarLink>
                </Tooltip>
              );
            })}
        </div>
        <div className="workspace-rail-utilities">
          <Tooltip
            {...workspaceRailTooltipProps}
            destroyOnHidden={false}
            trigger={searchOpen ? [] : workspaceRailTooltipProps.trigger}
            title={searchOpen ? undefined : searchLabel}
          >
            <SidebarRailButton
              aria-label={searchLabel}
              aria-haspopup="dialog"
              aria-expanded={searchOpen}
              onClick={() => setSearchCategory('all')}
            >
              <NavigationIcon name="search" active={searchOpen} />
            </SidebarRailButton>
          </Tooltip>
          <WorkspacePluginSlot beforeNavigate={history?.beforeNavigate} />
          <WorkspaceAccountMenu rail />
        </div>
        {expanded && (
          <div
            className="workspace-sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={interfaceCopy('调整导航宽度')}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={width ?? defaultWidth()}
            title={interfaceCopy('拖动调整宽度；双击恢复默认')}
            tabIndex={0}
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
