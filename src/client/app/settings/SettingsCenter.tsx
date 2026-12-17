import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import {
  Bell,
  Bot,
  CircleHelp,
  Layers,
  MonitorCheck,
  Plug,
  Puzzle,
  Settings,
  Sparkles,
  type LucideIcon
} from 'lucide-react';
import { NavigationIcon, type NavigationIconName } from '@keeco/shared/icons/NavigationIcon';
import { useState, type ReactNode } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  DesktopWindowProvider,
  useDesktopWindow
} from '@keeco/components/advanced/DesktopWindowContext';
import { SettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LOGIN_CONTINUE_PATH, useAuth } from '@keeco/shared/auth';
import {
  isSettingsManagedPath,
  settingsPageTitle,
  settingsSectionFor,
  translatedSettingsGroups
} from './settingsNavigation';
import { isMarketAuthoringPath } from '../../shared/menu/marketRoutes';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { NameAvatar, Button } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import './SettingsCenter.css';
import { useWorkspaceSidebar } from '../workspace/WorkspaceSidebarContext';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import next from '@keeco/shared/assets/mobile/settings/next.svg';
import {
  MobileSettingsDevice,
  mobileSettingsIcon,
  useMobileSettingDetails
} from './MobileSettings';

const settingsIcons: Partial<Record<NavigationIconName, LucideIcon>> = {
  settings: Settings,
  models: Layers,
  notifications: Bell,
  device: MonitorCheck,
  agents: Bot,
  plugins: Puzzle,
  skills: Sparkles,
  mcp: Plug,
  about: CircleHelp
};

function SettingsIcon({ name, active }: { name: NavigationIconName; active: boolean }) {
  const Icon = settingsIcons[name];
  return Icon ? (
    <Icon size={17} strokeWidth={1.7} />
  ) : (
    <NavigationIcon name={name} active={active} />
  );
}

export function SettingsCenter({ children }: { children: ReactNode }) {
  const location = useLocation();
  if (!isSettingsManagedPath(location.pathname)) return <>{children}</>;
  return <SettingsCenterContent>{children}</SettingsCenterContent>;
}

function SettingsCenterContent({ children }: { children: ReactNode }) {
  useInterfaceLanguage();
  const location = useLocation();
  const host = useDesktopWindow();
  const nativeMobile = !hostCapability('fullSettings');
  const compact = useMobileForm();
  const { user, status } = useAuth();
  const navigate = useNavigate();
  const shell = useSharedSessionLayout();
  const localIdentity = hostCapability('localIdentity', user);
  const index = location.pathname === '/settings' && !location.search && !location.hash;
  const sidebar = useWorkspaceSidebar('settings');
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const activeId = settingsSectionFor(location.pathname, location.search, location.hash);
  const mobileIndex = compact && index;
  const details = useMobileSettingDetails(mobileIndex && status === 'authenticated');
  const groups = translatedSettingsGroups({
    native: nativeMobile,
    local: isLocalOwner(user)
  })
    .map((group) => ({
      label: group.label,
      items: group.items
        .filter(
          (item) =>
            !(
              compact &&
              nativeMobile &&
              item.id === 'capability-agents' &&
              user?.unavailableFeatures?.includes('agentCatalog')
            )
        )
        .map((item) => ({
          ...item,
          // The first mobile level is the bare path, so the general panel needs its own address.
          href: compact && item.href === '/settings' ? '/settings?section=general' : item.href,
          label:
            compact && !index && item.id === activeId
              ? settingsPageTitle(location.pathname, location.search, location.hash)
              : item.label,
          detail: mobileIndex && details[item.id] && (
            <small className="mobile-settings-detail">{details[item.id]}</small>
          ),
          icon: (mobileIndex && mobileSettingsIcon(item.id)) || (
            <SettingsIcon name={item.navigationIcon} active={item.id === activeId} />
          )
        }))
    }))
    .filter((group) => group.items.length > 0);
  const layout = (
    <SettingsLayout
      mobile={{
        level: index ? 'index' : 'panel',
        onBack: () => {
          if (shell?.beforeNavigate?.() ?? true) navigate('/settings', { state: location.state });
        },
        indexTitle: (
          <span className="mobile-settings-title" data-android={androidPresentation() || undefined}>
            {interfaceCopy('设置')}
          </span>
        ),
        indexHeader:
          nativeMobile && status === 'authenticated' ? (
            <MobileSettingsDevice />
          ) : (
            !localIdentity && <SettingsIdentity />
          )
      }}
      hideHeading={location.pathname.startsWith('/settings/capabilities/')}
      title={interfaceCopy('设置')}
      navigationLabel={interfaceCopy('设置分类')}
      sidebar={sidebar}
      searchLabel={interfaceCopy('搜索设置')}
      emptyLabel={interfaceCopy('没有匹配的设置项')}
      groups={groups}
      activeId={activeId}
      toolbarRef={setToolbar}
      workspace={isMarketAuthoringPath(location.pathname)}
    >
      <DesktopWindowProvider
        value={{
          setCloseWarning: () => {},
          preservesDestination: () => false,
          ...host,
          embedded: true,
          navigationProvided: true,
          titlebarElement: toolbar
        }}
      >
        <PageErrorBoundary resetKey={location.key}>{children}</PageErrorBoundary>
      </DesktopWindowProvider>
    </SettingsLayout>
  );
  return (
    <>
      {layout}
      {managementEntry.prompt}
    </>
  );
}

function SettingsIdentity() {
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const location = useLocation();
  return (
    <header className="settings-identity">
      {status === 'authenticated' ? (
        <Link to="/profile" state={location.state} aria-label={interfaceCopy('个人中心')}>
          <NameAvatar fullText={user?.name} size={72} />
          <strong>{user?.name || interfaceCopy('我的账号')}</strong>
        </Link>
      ) : status === 'loading' ? (
        <ContentState busy title={interfaceCopy('正在读取…')} />
      ) : (
        <Button htmlType="button" onClick={() => requestLogin('manual')}>
          <NameAvatar fallbackText="K" size={72} />
          <strong>{interfaceCopy('登录 KeeCo')}</strong>
        </Button>
      )}
    </header>
  );
}

function SettingsIdentity() {
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const location = useLocation();
  return (
    <header className="settings-identity">
      {status === 'authenticated' ? (
        <Link to="/profile" state={location.state} aria-label={interfaceCopy('个人中心')}>
          <NameAvatar fullText={user?.name} size={64} />
          <span className="mobile-settings-device">
            <strong>{user?.name || interfaceCopy('我的账号')}</strong>
            <small>{interfaceCopy('个人中心')}</small>
          </span>
          <img src={next} alt="" />
        </Link>
      ) : status === 'loading' ? (
        <ContentState busy title={interfaceCopy('正在读取…')} />
      ) : (
        <Button htmlType="button" onClick={() => requestLogin('manual')}>
          <NameAvatar fallbackText="K" size={72} />
          <strong>{interfaceCopy('登录 KeeCo')}</strong>
        </Button>
      )}
    </header>
  );
}

export function SettingsProfileLayout() {
  const { user } = useAuth();
  const location = useLocation();
  if (hostCapability('localIdentity', user)) {
    const path = location.pathname.replace(/\/$/, '');
    if (['/profile', '/profile/card'].includes(path))
      return <Navigate to="/profile/devices" state={location.state} replace />;
    if (
      ['/profile/api-keys', '/profile/token', '/profile/billing', '/profile/insights'].includes(
        path
      )
    )
      return <Navigate to="/profile/devices" state={location.state} replace />;
  }
  if (user?.passwordChangeRequired) return <Navigate to={LOGIN_CONTINUE_PATH} replace />;
  return <Outlet />;
}
