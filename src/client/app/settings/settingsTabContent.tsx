import { ContentState } from '@keeco/components/basic';
import { lazy, Suspense, type ComponentProps, type ReactNode } from 'react';
import { MemoryRouter, UNSAFE_LocationContext, Navigate, useLocation } from 'react-router-dom';
import { pluginPageLoader } from '@keeco/shared/pluginUI/pluginPages';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { migratedSettingsHref } from '../pages/SettingsPage';
import { SettingsCenter } from './SettingsCenter';

const CapabilitiesPage = lazy(() => import('../pages/CapabilitiesPage'));
const SettingsPage = lazy(() => import('../pages/SettingsPage'));
const ModelSettingsPage = lazy(() => import('./ModelSettingsPage'));
const MobileDeviceData = lazy(() => import('./MobileDeviceData'));
const notificationsLoad = pluginPageLoader('/notifications');
const NotificationsPage = notificationsLoad ? lazy(notificationsLoad) : undefined;
const ProfilePage = lazy(() => import('../pages/ProfilePage'));

/**
 * The settings main tab runs the settings content on its own private router:
 * /settings-family links stay in the tab instead of steering the conversation
 * route. The seed (from a retired /settings deep link) is the only external
 * remount trigger.
 *
 * React Router forbids a <Router> inside another <Router>; the guard reads
 * only UNSAFE_LocationContext (useInRouterContext), so nulling that one
 * context composes the private router — the same way the market main tab
 * does. The tab resolves the address by inspection instead of a nested
 * <Routes>: a descendant route tree under the workspace's non-splat routes
 * never matches (react-router clips it), while location-derived content
 * keeps deep links, section redirects and internal navigation working.
 */
export function MainTabSettings({ address }: { address?: string }) {
  return (
    <UNSAFE_LocationContext.Provider value={OUTSIDE_ROUTER}>
      <MemoryRouter key={address ?? ''} initialEntries={[address || '/settings']}>
        <div className="settings-panel-host">
          <SettingsCenter>
            <Suspense fallback={<ContentState layout="fill" busy title="正在读取…" />}>
              <SettingsTabPage />
            </Suspense>
          </SettingsCenter>
        </div>
      </MemoryRouter>
    </UNSAFE_LocationContext.Provider>
  );
}

/** The router guard only tests context presence (`!= null`), not its value. */
const OUTSIDE_ROUTER = null as unknown as ComponentProps<typeof UNSAFE_LocationContext>['value'];

function SettingsTabPage(): ReactNode {
  const location = useLocation();
  if (location.pathname === '/notifications')
    return NotificationsPage ? <NotificationsPage /> : <UnavailableSurface />;
  if (location.pathname === '/settings/models') return <ModelSettingsPage />;
  if (location.pathname === '/settings/device-data') return <MobileDeviceData />;
  if (location.pathname.startsWith('/settings/capabilities/')) return <CapabilitiesPage embedded />;
  if (location.pathname.startsWith('/profile')) return <ProfilePage />;
  // Legacy ?section= destinations keep redirecting inside the tab.
  const migrated = migratedSettingsHref(location.search);
  if (migrated) return <Navigate replace to={migrated} />;
  return <SettingsPage />;
}
