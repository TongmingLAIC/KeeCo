import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { useLocation, type Location } from 'react-router-dom';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Tooltip } from '@keeco/components/basic';
// (Entry definitions live in ./workspaceNavEntries, shared with the phone bar.)
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { WorkspaceSearch } from '../desktop/WorkspaceSearch';
import { DesktopUpdateButton } from '../components/DesktopUpdateButton';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { WorkspacePluginSlot } from './WorkspacePluginSlot';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { WorkspaceMobileNav } from './WorkspaceMobileNav';
import { workspaceHomeEntry, availableWorkspaceNavEntries } from './workspaceNavEntries';
import { useQueryClient } from '@tanstack/react-query';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { standardPluginPackageOptions } from '../pages/standardPluginPackages';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';
import './WorkspacePanels.css';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import { capabilitySection } from './capabilitySections';
import { useWorkspaceSidebar } from './WorkspaceSidebarContext';

export function WorkspaceNavigation({
  surfaces,
  surfaceId,
  homeActive,
  activateApplication
}: {
  surfaces: { id: string; location: Location }[];
  surfaceId: string;
  homeActive: boolean;
  activateApplication: (id: string, fallback: string) => void;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const mobile = useMobileForm();
  const tablet = useTabletForm();
  const entries = availableWorkspaceNavEntries();
  // The rail can display the cached badge without starting a background catalog poll.
  const updates = usePluginUpdates(false);
  const { status, user } = useAuth();
  const client = useQueryClient();
  const { requestLogin } = useAuthChallenge();
  const history = useSharedSessionLayout();
  const surfaceSidebar = useWorkspaceSidebar(
    surfaceId === 'settings' || surfaceId === 'files' || surfaceId === 'knowledge'
      ? surfaceId
      : status === 'authenticated' && authSubjectId(user) && capabilitySection(location.pathname)
        ? 'capabilities'
        : undefined
  );
  const sidebar =
    homeActive && history
      ? { id: history.historyPanelId, open: history.historyOpen, toggle: history.toggleHistory }
      : surfaceSidebar;
  const sidebarToggleLabel = homeActive
    ? interfaceCopy(sidebar?.open ? '收起会话侧栏' : '展开会话侧栏')
    : interfaceCopy(sidebar?.open ? '收起侧栏' : '展开侧栏');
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
                    onOpen={() => {
                      const owner = authSubjectId(user);
                      if (
                        status === 'authenticated' &&
                        owner &&
                        (retained?.location.pathname ?? href) === marketPluginsPath
                      )
                        void client.prefetchQuery(
                          standardPluginPackageOptions(owner, user?.tenantId)
                        );
                    }}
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
          <DesktopUpdateButton collapsed />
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
          {history?.railDevicePicker}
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
