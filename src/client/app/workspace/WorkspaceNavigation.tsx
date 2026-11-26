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
  const historyToggleLabel = history?.historyOpen
    ? interfaceCopy('收起会话侧栏')
    : interfaceCopy('展开会话侧栏');
  const homeLabel =
    history && homeActive
      ? `${workspaceHomeEntry.title} · ${historyToggleLabel}`
      : workspaceHomeEntry.title;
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
          <Tooltip {...workspaceRailTooltipProps} title={homeLabel}>
            {history && homeActive ? (
              <SidebarRailButton
                aria-label={`${workspaceHomeEntry.title}，${historyToggleLabel}`}
                aria-current="page"
                aria-expanded={history.historyOpen}
                onClick={history.toggleHistory}
              >
                <NavigationIcon name="home" active collapsed={!history.historyOpen} />
              </SidebarRailButton>
            ) : (
              <SidebarLink
                kind="rail"
                to={workspaceHomeEntry.href}
                aria-label={workspaceHomeEntry.title}
                aria-current={homeActive ? 'page' : undefined}
              >
                <NavigationIcon name="home" active={homeActive} />
              </SidebarLink>
            )}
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
