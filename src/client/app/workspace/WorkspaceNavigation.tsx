import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Tooltip } from '@keeco/components/basic';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
// (Entry definitions live in ./workspaceNavEntries, shared with the phone bar.)
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { WorkspaceSearch } from '../desktop/WorkspaceSearch';
import { useSharedSessionLayout } from '../session/SessionLayout';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { workspaceHomeEntry, workspaceNavEntries } from './workspaceNavEntries';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import { WorkspaceSidebarHistory } from './WorkspaceSessionSidebar';
import { PanelLeft, PanelLeftClose, Plus } from 'lucide-react';
import './WorkspaceSidebar.css';

const railEntries = workspaceNavEntries.filter((entry) => entry.key !== workspaceHomeEntry.key);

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
  const mobile = useCompactViewport();
  const updates = usePluginUpdates(!mobile);
  const { status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const { profile: branding } = useBranding();
  const history = useSharedSessionLayout();
  // The rail sidebar absorbs the session column: one bar, expanded by default
  // on the desktop, a pure icon rail when collapsed.
  const [expanded, setExpanded] = useState(true);
  const sidebar = history
    ? {
        beforeNavigate: history.beforeNavigate,
        homeStartupVisible: history.homeStartupVisible,
        setSidebarPending: history.setSidebarPending,
        setHistoryFetchPending: history.setHistoryFetchPending
      }
    : undefined;
  const searchLabel = interfaceCopy('搜索全部内容');
  const [searchOpen, setSearchOpen] = useState(false);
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
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', shortcut);
    const openSearch = () => setSearchOpen(true);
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
        <WorkspaceMobileNav surfaces={surfaces} activateApplication={activateApplication} />
        <WorkspaceSearch
          open={searchOpen}
          signedIn={status === 'authenticated'}
          onClose={() => setSearchOpen(false)}
          beforeNavigate={history?.beforeNavigate}
          onLogin={() => {
            setSearchOpen(false);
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
    const entry = railEntries.find(({ key }) => key === 'capabilities')!;
    const retained = [...surfaces]
      .reverse()
      .find((item) => entry.matches(item.location.pathname, item.location.search));
    const active = entry.matches(location.pathname, location.search);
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

  return (
    <>
      <nav
        className={`workspace-sidebar${expanded ? '' : ' is-collapsed'}`}
        aria-label={interfaceCopy('主导航')}
        data-expanded={expanded || undefined}
      >
        <div className="workspace-sidebar-brand">
          {expanded ? (
            <>
              <Link to="/" className="workspace-sidebar-logo" aria-label={interfaceCopy('返回主页')}>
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
                onClick={() => setExpanded(false)}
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
              onClick={() => setExpanded(true)}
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
            <Plus size={15} />
            {interfaceCopy('新会话')}
          </SidebarLink>
        )}
        <div className="workspace-rail-primary">
          {expanded ? (
            <>
              <SidebarLink
                kind="entry"
                className="workspace-sidebar-entry"
                to={workspaceHomeEntry.href}
                aria-current={homeActive ? 'page' : undefined}
              >
                <NavigationIcon name={workspaceHomeEntry.icon} active={homeActive} />
                <span>{workspaceHomeEntry.title}</span>
              </SidebarLink>
              {railEntries.map(({ key, title, href, icon, matches }) => {
                if (key === 'capabilities') return renderCapabilityEntry(true);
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
                  >
                    <NavigationIcon name={icon} active={active} />
                    <span>{title}</span>
                  </SidebarLink>
                );
              })}
            </>
          ) : (
            <>
              <Tooltip {...workspaceRailTooltipProps} title={workspaceHomeEntry.title}>
                <SidebarLink
                  kind="rail"
                  to={workspaceHomeEntry.href}
                  aria-label={workspaceHomeEntry.title}
                  aria-current={homeActive ? 'page' : undefined}
                >
                  <NavigationIcon name="home" active={homeActive} />
                </SidebarLink>
              </Tooltip>
              {railEntries.map(({ key, title, href, icon, matches }) => {
                const retained = [...surfaces]
                  .reverse()
                  .find((item) => matches(item.location.pathname, item.location.search));
                const active = matches(location.pathname, location.search);
                if (key === 'capabilities') return renderCapabilityEntry(false);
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
            </>
          )}
        </div>
        <div className="workspace-sidebar-history">
          {/* The session column stays mounted across collapse so its reads
              and scroll survive; the collapsed rail only hides it. */}
          {sidebar ? (
            <WorkspaceSidebarHistory
              unified
              hidden={!expanded}
              beforeNavigate={sidebar.beforeNavigate}
              homeStartupVisible={sidebar.homeStartupVisible}
              onSidebarPendingChange={sidebar.setSidebarPending}
              onFetchPendingChange={sidebar.setHistoryFetchPending}
            />
          ) : null}
        </div>
        <div className="workspace-rail-utilities">
          <Tooltip {...workspaceRailTooltipProps} title={searchOpen ? undefined : searchLabel}>
            <SidebarRailButton
              aria-label={searchLabel}
              aria-haspopup="dialog"
              aria-expanded={searchOpen}
              onClick={() => setSearchOpen(true)}
            >
              <NavigationIcon name="search" active={searchOpen} />
            </SidebarRailButton>
          </Tooltip>
          <WorkspaceAccountMenu rail />
        </div>
      </nav>
      <WorkspaceSearch
        open={searchOpen}
        signedIn={status === 'authenticated'}
        onClose={() => setSearchOpen(false)}
        beforeNavigate={history?.beforeNavigate}
        onLogin={() => {
          setSearchOpen(false);
          requestLogin('manual');
        }}
      />
    </>
  );
}
