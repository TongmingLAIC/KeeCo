import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { useManagementScopes } from '../../shared/auth/useManagementScopes';
import { Suspense, useState, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import {
  DesktopWindowProvider,
  useDesktopWindow
} from '@keeco/components/advanced/DesktopWindowContext';
import { SettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LOGIN_CONTINUE_PATH, useAuth } from '@keeco/shared/auth';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';
import {
  isSettingsManagedPath,
  settingsPageTitle,
  settingsSectionFor,
  translatedSettingsGroups
} from './settingsNavigation';
import { isMarketAuthoringPath } from '../../shared/menu/marketRoutes';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { MobileSettingsIndex } from '../pages/MobileSettingsIndex';

export function SettingsCenter({ children }: { children: ReactNode }) {
  const location = useLocation();
  const compact = useCompactViewport();
  if (compact && location.pathname === '/settings' && !location.search && !location.hash)
    return <MobileSettingsIndex />;
  if (!isSettingsManagedPath(location.pathname)) return <>{children}</>;
  return <SettingsCenterContent>{children}</SettingsCenterContent>;
}

function SettingsCenterContent({ children }: { children: ReactNode }) {
  useInterfaceLanguage();
  const location = useLocation();
  const host = useDesktopWindow();
  const nativeMobile = hasMobileNativeCarrier();
  const compact = useCompactViewport();
  const { user } = useAuth();
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const activeId = settingsSectionFor(location.pathname, location.search, location.hash);
  const { scopes } = useManagementScopes(user);
  const groups = translatedSettingsGroups({
    management: scopes.length > 0,
    native: nativeMobile,
    local: user?.kind === 'local-owner'
  })
    .map((group) => ({
      label: group.label,
      items: group.items.map((item) => ({
        ...item,
        label:
          compact && item.id === activeId
            ? settingsPageTitle(location.pathname, location.search, location.hash)
            : item.label,
        icon:
          'navigationIcon' in item ? (
            <NavigationIcon name={item.navigationIcon} active={item.id === activeId} />
          ) : (
            <item.Icon size={24} aria-hidden />
          )
      }))
    }))
    .filter((group) => group.items.length > 0);
  return (
    <SettingsLayout
      mobileDirectory
      hideHeading={location.pathname.startsWith('/settings/capabilities/')}
      title={interfaceCopy('设置')}
      navigationLabel={interfaceCopy('设置分类')}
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
        <Suspense
          fallback={
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy('正在打开…')}
            </StatusNotice>
          }
        >
          {children}
        </Suspense>
      </DesktopWindowProvider>
    </SettingsLayout>
  );
}

export function SettingsProfileLayout() {
  const { user } = useAuth();
  const location = useLocation();
  if (user?.kind === 'local-owner' || hasMobileNativeCarrier()) {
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
