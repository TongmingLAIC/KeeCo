import { MobileSessionSwitcher } from '../session/MobileSessionSwitcher';
import { useMobileSwitchHistory } from './useMobileSwitchHistory';
import { settingsEntryState } from '../settings/settingsNavigation';
import { Button, IconButton } from '@keeco/components/basic';
import { SidebarQuickAction } from '@keeco/components/advanced/SidebarNavigation';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import capabilities from '@keeco/shared/assets/mobile/sidebar/capabilities.svg';
import { MobileWordmark } from '@keeco/components/mobile/MobileWordmark';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import './TabletNavigation.css';
import { PanelLeft, Search, Plus, ChevronDown, House, Smartphone } from 'lucide-react';
import { type MouseEvent, useRef } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import {
  homeDeviceParams,
  isDesktopHome,
  peerDirectoryView,
  peerHomePath
} from '../desktop/isDesktopHome';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { MobileSessionListContext, useMobileSessionList } from '../session/MobileSessionList';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { mobileNavigationDevice, sessionReturnPath } from '../session/sessionReturnPath';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import type { WorkspaceNavEntry } from './workspaceNavEntries';

const mobileIcons: Partial<Record<string, SpectrumIconName>> = {
  home: 'home',
  projects: 'project',
  files: 'folder',
  knowledge: 'knowledge',
  capabilities: 'agent',
  automation: 'workflow'
};

export function WorkspaceMobileNav({
  entries,
  tablet = false,
  tabletSidebar,
  surfaces,
  activateApplication
}: {
  tablet?: boolean;
  tabletSidebar?: { id: string; open: boolean; toggle(): void } | null;
  entries: readonly WorkspaceNavEntry[];
  surfaces: { id: string; location: Location }[];
  activateApplication: (id: string, fallback: string) => void;
}) {
  useInterfaceLanguage();
  const history = useSharedSessionLayout();
  const location = useLocation();
  const navigate = useNavigate();
  const { status, user } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const recent = history?.recentHistory;
  const rememberedHome = useRef('/');
  const rememberedSession = useRef<string | undefined>(undefined);
  if (location.pathname === '/' && location.search) rememberedHome.current = `/${location.search}`;
  if (/^\/session(?:\/|$)/.test(location.pathname))
    rememberedSession.current = `${location.pathname}${location.search}${location.hash}`;
  const beforeNavigate = () => {
    if (history?.beforeNavigate?.() === false) return false;
    if (!tablet && history?.historyOpen) history.toggleHistory();
    return true;
  };
  const guardLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!beforeNavigate()) event.preventDefault();
  };
  const returnTo = sessionReturnPath(location.state?.sessionReturnTo);
  const params = new URLSearchParams(location.search);
  const device = mobileNavigationDevice(location);
  const peer = !tablet && device;
  const projects = peer && peerDirectoryView(params) === 'projects';
  const local = !tablet && !device && status === 'authenticated';
  const switchHistory = useMobileSwitchHistory(local);
  const list = useMobileSessionList({
    sessions: local ? (recent?.sessions ?? []) : [],
    active: local && !!history?.historyOpen,
    scope: location.key,
    hasMore: recent?.home?.hasMore,
    loading: recent?.loading,
    failed: !!recent?.error || recent?.home?.moreFailed,
    loadMore: recent?.home?.loadMore,
    onChanged: history?.refreshHistory
  });
  const localProjects = !tablet && !device && location.pathname === '/projects';
  const inSession = /^\/session(?:\/|$)/.test(location.pathname);
  const inHomeArea = inSession || location.pathname === '/' || location.pathname === '/desktop';
  const home = device
    ? peerHomePath(device)
    : localProjects
      ? (recent?.home?.href ?? rememberedHome.current)
      : returnTo?.startsWith('/?') || returnTo === '/'
        ? returnTo
        : !inHomeArea && recent?.activeSession
          ? `/session/${encodeURIComponent(recent.activeSession.id)}`
          : !inHomeArea && rememberedSession.current
            ? rememberedSession.current
            : '/';
  if (local) {
    return (
      <MobileSessionListContext value={list}>
        <MobileSessionSwitcher
          {...switchHistory}
          footer={
            list.selecting ? (
              list.footer
            ) : (
              <footer className="mobile-switcher-footer">
                <Link to={home} onClick={guardLink}>
                  <House size={20} strokeWidth={1.8} aria-hidden />
                  {interfaceCopy('主页')}
                </Link>
                {!hostCapability('deviceActions') && (
                  <nav className="mobile-switcher-apps" aria-label={interfaceCopy('应用')}>
                    {entries
                      .filter((entry) => entry.key !== 'home')
                      .map((entry) => {
                        const retained = [...surfaces]
                          .reverse()
                          .find((item) =>
                            entry.matches(item.location.pathname, item.location.search)
                          );
                        return (
                          <Link
                            key={entry.key}
                            to={retained?.location ?? entry.href}
                            onClick={(event) => {
                              event.preventDefault();
                              if (!beforeNavigate()) return;
                              if (retained) activateApplication(retained.id, entry.href);
                              else navigate(entry.href);
                            }}
                          >
                            {entry.label}
                          </Link>
                        );
                      })}
                  </nav>
                )}
                <MobileHomeDevices
                  variant="footer"
                  selected=""
                  renderTrigger={(label) => (
                    <span className="mobile-switcher-device">
                      <Smartphone size={19} strokeWidth={1.8} aria-hidden />
                      <span>{label}</span>
                      <ChevronDown size={14} strokeWidth={1.8} aria-hidden />
                    </span>
                  )}
                  onSelect={(id) => {
                    if (id && beforeNavigate()) navigate(peerHomePath(id));
                  }}
                />
                {hostCapability('accountMenu') ? (
                  <WorkspaceAccountMenu settingsTrigger beforeNavigate={beforeNavigate} />
                ) : (
                  <Link
                    to="/settings"
                    state={settingsEntryState(location)}
                    onClick={guardLink}
                    aria-label={interfaceCopy('设置')}
                  >
                    <span className="mobile-menu-settings" aria-hidden />
                  </Link>
                )}
              </footer>
            )
          }
        />
        {list.dialogs}
      </MobileSessionListContext>
    );
  }
  return (
    <div
      className={tablet ? 'tablet-navigation' : 'mobile-menu-content'}
      data-android={(!tablet && androidPresentation()) || undefined}
    >
      {list.selecting ? (
        list.header
      ) : (
        <header className="mobile-menu-heading">
          <Link to={home} onClick={guardLink} aria-label={interfaceCopy('返回首页')}>
            <MobileWordmark />
          </Link>
          {tablet ? (
            tabletSidebar && (
              <IconButton
                htmlType="button"
                label={interfaceCopy(tabletSidebar.open ? '收起侧栏' : '展开侧栏')}
                aria-controls={tabletSidebar.id}
                aria-expanded={tabletSidebar.open}
                onClick={tabletSidebar.toggle}
                icon={<PanelLeft size={18} />}
              />
            )
          ) : (
            <IconButton
              htmlType="button"
              label={interfaceCopy('收起导航')}
              shape="circle"
              surface="soft"
              icon={<span className="mobile-menu-close" aria-hidden />}
              aria-controls={history?.historyPanelId}
              onClick={history?.toggleHistory}
            />
          )
        ) : (
          <IconButton
            htmlType="button"
            label={interfaceCopy('收起导航')}
            shape="circle"
            surface="soft"
            icon={<span className="mobile-menu-close" aria-hidden />}
            aria-controls={history?.historyPanelId}
            onClick={history?.toggleHistory}
          />
        )}
      </header>
      <div className="mobile-menu-scroll">
        {!device && (
          <div className="mobile-menu-create" inert={list.selecting}>
            <Link
              to="/"
              state={{ newConversation: true }}
              onClick={(event) => {
                if (!history?.requestNewSession) return guardLink(event);
                event.preventDefault();
                history.requestNewSession();
              }}
            >
              <Plus size={17} aria-hidden />
              {interfaceCopy('新会话')}
            </Link>
          </div>
        )}
        <nav
          className="mobile-menu-links"
          aria-label={interfaceCopy('应用')}
          inert={list.selecting}
        >
          {entries.map(({ key, label, href, icon, matches }) => {
            const active = projects
              ? key === 'projects'
              : matches(location.pathname, location.search);
            const artwork = mobileIcons[key];
            let destination: string | undefined;
            if (key === 'home' && (peer || localProjects || active)) destination = home;
            else if (key === 'projects' && peer) destination = peerHomePath(device, 'projects');
            else if (key === 'capabilities') destination = marketRootPath;
            return (
              <Link
                key={key}
                to={destination ?? href}
                aria-current={active ? 'page' : undefined}
                onClick={(event) => {
                  if (destination) return guardLink(event);
                  event.preventDefault();
                  if (!beforeNavigate()) return;
                  const retained = [...surfaces]
                    .reverse()
                    .find((item) => matches(item.location.pathname, item.location.search));
                  if (key === 'home' && retained?.location.state?.newConversation) navigate(home);
                  else if (retained) activateApplication(retained.id, href);
                  else navigate(href);
                }}
              >
                <span className="mobile-menu-artwork">
                  {!tablet && key === 'capabilities' ? (
                    <img src={capabilities} alt="" />
                  ) : artwork ? (
                    <SpectrumIcon name={artwork} fitArtwork size={tablet ? 24.5385 : 21.154} />
                  ) : (
                    <NavigationIcon name={icon} active={active} />
                  )}
                </span>
                <span>{key === 'capabilities' ? interfaceCopy('能力中心') : label}</span>
              </Link>
            );
          })}
        </nav>
        {tablet ? (
          <Button
            type="text"
            className="mobile-menu-tablet-search"
            icon={<Search size={19} />}
            onClick={() => window.dispatchEvent(new CustomEvent('keeco:open-search'))}
          >
            {interfaceCopy('搜索')}
          </Button>
        ) : (
          <MobileMenuHistory
            key={location.key}
            remote={!!device}
            projects={directory}
            onSearch={() => {
              if (device) {
                if (beforeNavigate()) navigate(peerHomePath(device, 'search'));
              } else {
                history?.toggleHistory();
                window.dispatchEvent(new Event('keeco:open-search'));
              }
            }}
          />
        )}
      </div>
      <footer className="mobile-menu-footer">
        {status === 'authenticated' ? (
          <>
            {!tablet && (
              <MobileHomeDevices
                variant="footer"
                localLabel={hostCapability('mobileRuntime') ? undefined : user?.deviceName}
                selected={device}
                onSelect={(id) => {
                  if (!beforeNavigate()) return;
                  const onHome = isDesktopHome(location);
                  navigate(
                    {
                      pathname: '/',
                      search: homeDeviceParams(onHome ? location.search : '', id).toString()
                    },
                    { replace: onHome }
                  );
                }}
              />
            )}
            {hostCapability('accountMenu') ? (
              <WorkspaceAccountMenu beforeNavigate={beforeNavigate} />
            ) : (
              <Link
                to="/settings"
                state={settingsEntryState(location)}
                onClick={guardLink}
                aria-label={interfaceCopy('设置')}
              >
                {tablet ? (
                  <>
                    <SpectrumIcon name="settings" size={24} />
                    {interfaceCopy('设置')}
                  </>
                ) : (
                  <span className="mobile-menu-settings" aria-hidden />
                )}
              </Link>
            )}
          </>
        ) : (
          <Button
            htmlType="button"
            onClick={() => {
              history?.toggleHistory();
              requestLogin('manual');
            }}
          >
            {interfaceCopy('登录')}
          </Button>
        )}
      </footer>
    </div>
  );
  return <MobileSessionListContext value={list}>{content}</MobileSessionListContext>;
}

function MobileMenuHistory({ remote, onSearch }: { remote: boolean; onSearch: () => void }) {
  const rows = useSharedSessionLayout()?.mobileDeviceHistory;
  return (
    <nav className="mobile-menu-history" aria-label={interfaceCopy('会话历史')}>
      <div className="mobile-menu-history-heading">
        {remote && rows && <span>{interfaceCopy('设备会话')}</span>}
        <SidebarQuickAction
          label={interfaceCopy('搜索')}
          className="mobile-menu-search"
          icon={<span className="mobile-menu-magnifier" aria-hidden />}
          onClick={onSearch}
        />
      </div>
      {remote && rows && <div className="sess-history sess-history-sheet">{rows}</div>}
    </nav>
  );
}
