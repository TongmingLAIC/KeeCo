import { sessionNavigation } from '../plugins/sessionNavigation';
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
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import './TabletNavigation.css';
import { PanelLeft, Search, Plus, ChevronDown, House } from 'lucide-react';
import { type MouseEvent } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { isDesktopHome, peerDirectoryView, peerHomePath } from '@keeco/shared/menu/homeDevice';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { MobileSessionListContext, useMobileSessionList } from '../session/MobileSessionList';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { mobileNavigationDevice, sessionReturnPath } from '../session/sessionReturnPath';
import { WorkspaceAccountMenu } from './WorkspaceAccountMenu';
import { isWorkspaceHomePath, type WorkspaceNavEntry } from './workspaceNavEntries';

import { materialsPanelHref } from './materialsPanel';
import { keePanelHref } from './keePanel';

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
  const { status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const recent = history?.recentHistory;
  const beforeNavigate = () => {
    if (history?.beforeNavigate?.() === false) return false;
    if (!tablet && history?.historyOpen) history.toggleHistory();
    return true;
  };
  const guardLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!beforeNavigate()) event.preventDefault();
  };
  // The 资料 and Kee entries open the session window's main tabs directly
  // instead of the retired surfaces' redirect hop.
  const entryDestination = (key: string, href: string) =>
    key === 'resources'
      ? materialsPanelHref(href, '')
      : key === 'kee'
        ? keePanelHref(href, '')
        : href;
  const returnTo = sessionReturnPath(location.state?.sessionReturnTo);
  const params = new URLSearchParams(location.search);
  const device = mobileNavigationDevice(location);
  const peer = !tablet && device;
  const peerSection =
    peer && entries.find((entry) => entry.peerView && entry.peerView === peerDirectoryView(params));
  const showSwitcher = !tablet && status === 'authenticated';
  const local = showSwitcher && !device;
  const switchHistory = sessionNavigation.useMobileSwitchHistory(local, history);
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
  const localDirectory =
    !tablet &&
    !device &&
    entries.some((entry) => entry.peerView && entry.matches(location.pathname, location.search));
  const home = device
    ? peerHomePath(device)
    : localDirectory
      ? (recent?.home?.href ?? '/')
      : returnTo?.startsWith('/?') || returnTo === '/'
        ? returnTo
        : '/';
  if (showSwitcher && sessionNavigation.Switcher) {
    return (
      <MobileSessionListContext value={local ? list : null}>
        <sessionNavigation.Switcher
          key={device}
          {...switchHistory}
          deviceId={device}
          footer={
            local && list.selecting ? (
              list.footer
            ) : (
              <footer className="mobile-switcher-footer">
                <Link
                  to={device ? peerHomePath(device) : '/'}
                  onClick={guardLink}
                  aria-current={
                    isWorkspaceHomePath(location.pathname, location.search) ? 'page' : undefined
                  }
                >
                  <House size={20} strokeWidth={1.8} aria-hidden />
                  {interfaceCopy('主页')}
                </Link>
                {device && (
                  <Button
                    type="text"
                    icon={<Search size={20} strokeWidth={1.8} aria-hidden />}
                    onClick={() => {
                      if (beforeNavigate()) navigate(peerHomePath(device, 'search'));
                    }}
                  >
                    {interfaceCopy('搜索')}
                  </Button>
                )}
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
                              if (retained)
                                activateApplication(
                                  retained.id,
                                  entryDestination(entry.key, entry.href)
                                );
                              else navigate(entryDestination(entry.key, entry.href));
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
                  selected={device}
                  renderTrigger={(label, icon) => (
                    <span className="mobile-switcher-device">
                      {icon}
                      <span>{label}</span>
                      <ChevronDown size={14} strokeWidth={1.8} aria-hidden />
                    </span>
                  )}
                  onSelect={(id) => {
                    if (id !== device && beforeNavigate())
                      navigate(id ? peerHomePath(id) : '/', { replace: isDesktopHome(location) });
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
        {local && list.dialogs}
      </MobileSessionListContext>
    );
  }
  return (
    <div
      className={tablet ? 'tablet-navigation' : 'mobile-menu-content'}
      data-android={(!tablet && androidPresentation()) || undefined}
    >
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
        )}
      </header>
      <div className="mobile-menu-scroll">
        {!device && (
          <div className="mobile-menu-create">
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
        <nav className="mobile-menu-links" aria-label={interfaceCopy('应用')}>
          {entries.map(({ key, label, href, icon, matches, mobileIcon: artwork, peerView }) => {
            const active = peerSection
              ? key === peerSection.key
              : matches(location.pathname, location.search);
            let destination: string | undefined;
            if (key === 'home' && (peer || localDirectory || active)) destination = home;
            else if (peerView && peer) destination = peerHomePath(device, peerView);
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
                  if (key === 'home' && (active || retained?.location.state?.newConversation))
                    navigate(home);
                  else if (retained) activateApplication(retained.id, entryDestination(key, href));
                  else navigate(entryDestination(key, href));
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
                <span>{label}</span>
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
          <nav className="mobile-menu-history" aria-label={interfaceCopy('会话历史')}>
            <div className="mobile-menu-history-heading">
              <SidebarQuickAction
                label={interfaceCopy('搜索')}
                className="mobile-menu-search"
                icon={<span className="mobile-menu-magnifier" aria-hidden />}
                onClick={() => {
                  history?.toggleHistory();
                  window.dispatchEvent(new Event('keeco:open-search'));
                }}
              />
            </div>
          </nav>
        )}
      </div>
      <footer className="mobile-menu-footer">
        {status === 'authenticated' ? (
          <>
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
}
