import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { useLocation, type Location } from 'react-router-dom';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Tooltip } from '@keeco/components/basic';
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
  const mobile = useCompactViewport();
  const updates = usePluginUpdates(!mobile);
  const { status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const history = useSharedSessionLayout();
  // The session history column persists on every workspace surface, so the
  // rail toggle drives it from every application window. Surface category
  // columns keep their own presentation until their phases rework them.
  const sidebar = history
    ? { id: history.historyPanelId, open: history.historyOpen, toggle: history.toggleHistory }
    : undefined;
  const sidebarToggleLabel = interfaceCopy(sidebar?.open ? '收起会话侧栏' : '展开会话侧栏');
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
          {railEntries.map(({ key, title, href, icon, matches }) => {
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
