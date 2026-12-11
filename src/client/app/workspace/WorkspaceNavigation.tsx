import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Tooltip } from '@keeco/components/basic';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
// (Entry definitions live in ./workspaceNavEntries, shared with the phone bar.)
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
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
      <nav className="workspace-rail" aria-label={interfaceCopy('主导航')}>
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
