import { settingsEntryState } from '../settings/settingsNavigation';
import { Button, IconButton } from '@keeco/components/basic';
import { SidebarQuickAction } from '@keeco/components/advanced/SidebarNavigation';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import capabilities from '@keeco/shared/assets/mobile/sidebar/capabilities.svg';
import { MobileWordmark } from '@keeco/components/mobile/MobileWordmark';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import './TabletNavigation.css';
import { PanelLeft, Search, Plus } from 'lucide-react';
import { useContext, useState, type MouseEvent } from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import {
  homeDeviceParams,
  isDesktopHome,
  peerDirectoryView,
  peerHomePath
} from '../desktop/isDesktopHome';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { MobileHistoryMore } from '../session/MobileHistoryMore';
import { MobileSessionListContext, useMobileSessionList } from '../session/MobileSessionList';
import { CreateProjectDialog } from '../session/ProjectControls';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { sessionReturnPath } from '../session/sessionReturnPath';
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
  const [creating, setCreating] = useState(false);
  const recent = history?.recentHistory;
  const catalog = recent?.home?.catalog;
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
  const device = params.get(/^\/session\//.test(location.pathname) ? 'device' : 'homeDevice') ?? '';
  const peer = !tablet && device;
  const projects = peer && peerDirectoryView(params) === 'projects';
  const directory = params.get('navigation') === 'projects';
  const local =
    !tablet &&
    !device &&
    !directory &&
    status === 'authenticated' &&
    !!history?.mobileSidebarHistory;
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
  const home = device
    ? peerHomePath(device)
    : localProjects
      ? (recent?.home?.href ?? '/')
      : returnTo?.startsWith('/?') || returnTo === '/'
        ? returnTo
        : '/';
  const content = (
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
          )}
        </header>
      )}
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
            {!tablet && status === 'authenticated' && (
              <SidebarQuickAction
                htmlType="button"
                label={interfaceCopy('新建项目')}
                iconOnly
                icon={<span className="mobile-menu-project" aria-hidden />}
                disabled={!catalog?.available || catalog.loading || !!catalog.error}
                onClick={() => setCreating(true)}
              />
            )}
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
      {list.selecting ? (
        list.footer
      ) : (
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
      )}
      {list.dialogs}
      <CreateProjectDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(project) => {
          setCreating(false);
          if (beforeNavigate()) navigate(projectManagementHref(project.id));
        }}
      />
    </div>
  );
  return <MobileSessionListContext value={list}>{content}</MobileSessionListContext>;
}

function MobileMenuHistory({
  remote,
  projects,
  onSearch
}: {
  remote: boolean;
  projects: boolean;
  onSearch: () => void;
}) {
  const history = useSharedSessionLayout();
  const list = useContext(MobileSessionListContext);
  const rows = history?.mobileSidebarHistory;
  const recent = history?.recentHistory;
  return (
    <nav className="mobile-menu-history" aria-label={interfaceCopy('会话历史')}>
      <div className="mobile-menu-history-heading" inert={list?.selecting}>
        {rows && (
          <span>{interfaceCopy(remote ? '设备会话' : projects ? '项目与会话' : '最近使用')}</span>
        )}
        <SidebarQuickAction
          label={interfaceCopy('搜索')}
          className="mobile-menu-search"
          icon={<span className="mobile-menu-magnifier" aria-hidden />}
          onClick={onSearch}
        />
      </div>
      {rows && (
        <div className="sess-history sess-history-sheet">
          {remote || projects ? (
            rows.all
          ) : (
            <>
              {rows.recent}
              {recent?.error && recent.home ? (
                <LoadFailure
                  title={recent.error}
                  onRetry={recent.home.retry}
                  isFetching={recent.loading}
                />
              ) : (
                <MobileHistoryMore
                  active={!!history?.historyOpen && !list?.busy}
                  hasMore={!!recent?.home?.hasMore}
                  loading={!!recent?.loading}
                  failed={recent?.home?.moreFailed}
                  onLoad={recent?.home?.loadMore}
                />
              )}
            </>
          )}
        </div>
      )}
    </nav>
  );
}
