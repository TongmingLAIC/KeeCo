import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Activity, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Link,
  matchRoutes,
  useLocation,
  useNavigate,
  useRoutes,
  type Location,
  type RouteObject
} from 'react-router-dom';
import { ContentState, PageErrorBoundary } from '@keeco/components/basic';
import { DesktopWindowProvider } from '@keeco/components/advanced/DesktopWindowContext';
import { useAuth } from '@keeco/shared/auth';
import { hasManagementSurface } from '@keeco/shared/auth/managementSurface';
import { useNativeBackIntentController } from '../../shared/hooks/useNativeBackIntent';
import { isDesktopHome } from '../desktop/isDesktopHome';
import { menuAccountKey, rememberLastPage } from '../../shared/menu/preferences';
import { normalizeManagementPathname, resolveManagementRoute } from '../../shared/menu/resolve';
import DesktopHome from '../desktop/DesktopHome';
import SessionLayout from '../session/SessionLayout';
import { applicationForLocation, type DesktopApplication } from './applications';
import { WorkspaceNavigation } from './WorkspaceNavigation';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import {
  MaterialsMobileHead,
  MaterialsNavigation,
  MaterialHistory,
  materialSection
} from './MaterialsNavigation';
import { LocalFoldersProvider } from './LocalFolders';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import './UnifiedWorkspace.css';

interface Surface {
  id: string;
  application?: DesktopApplication;
  location: Location;
}
const homeLocation: Location = { pathname: '/', search: '', hash: '', state: null, key: 'home' };
function surfaceFor(location: Location): Surface {
  if (isDesktopHome(location)) return { id: 'home', location };
  const application = applicationForLocation(location);
  return { id: application.id, application, location };
}
function RouteContent({ routes, location }: { routes: RouteObject[]; location: Location }) {
  return useRoutes(routes, location);
}

/** Stable application shell. The legacy filename is retained for route imports. */
export default function DesktopWorkspace(props: { routes: RouteObject[] }) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const location = useLocation();
  const managementEnabled = hasManagementSurface(user);
  const normalized = normalizeManagementPathname(location.pathname);
  if (normalized && /^\/(tenant|center)(\/|$)/.test(normalized) && !managementEnabled)
    return (
      <main className="workspace-entry-state">
        <ContentState
          layout="fill"
          title={interfaceCopy('当前入口不可用。')}
          actions={<Link to="/">{interfaceCopy('返回首页')}</Link>}
        />
      </main>
    );
  // Clear retained pages when ownership or the available product surface changes.
  return (
    <WorkspaceHost
      key={`${authSubjectId(user) ?? user?.id}:${user?.tenantId}:${managementEnabled}`}
      {...props}
    />
  );
}

function WorkspaceHost({ routes }: { routes: RouteObject[] }) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  // The ONE subscription for native hardware-back intents; inert without a
  // native carrier, so web/desktop behavior stays byte-for-byte the same.
  useNativeBackIntentController();
  const current = surfaceFor(location);
  const homeActive = current.id === 'home' || current.id === 'session';
  const [surfaces, setSurfaces] = useState<Surface[]>(() =>
    current.id === 'home' ? [current] : [{ id: 'home', location: homeLocation }, current]
  );
  const [lastLocation, setLastLocation] = useState(location);
  const warnings = useRef(new Map<string, string>());
  if (lastLocation !== location) {
    setLastLocation(location);
    setSurfaces((previous) => [...previous.filter((item) => item.id !== current.id), current]);
  }
  useEffect(() => {
    const managed = resolveManagementRoute(location.pathname);
    if (managed)
      rememberLastPage(
        menuAccountKey(user),
        managed.applicationId,
        location.pathname + location.search
      );
  }, [location.pathname, location.search, user]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!warnings.current.size) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, []);
  const activateApplication = useCallback(
    (id: string, fallback: string) => {
      const surface = surfaces.find((item) => item.id === id);
      if (surface) navigate(surface.location, { state: surface.location.state });
      else navigate(fallback);
    },
    [navigate, surfaces]
  );
  // The host's own document-dirty warnings refuse a native hardware-BACK
  // route pop for the surface the user is leaving — the same protection the
  // beforeunload guard gives the page on the web.
  const routeBackRefusal = useCallback(() => !warnings.current.has(current.id), [current.id]);

  return (
    <LocalFoldersProvider host={readHostBridge()?.localFiles}>
      <SessionLayout
        historyAvailable={homeActive}
        routeBackRefusal={routeBackRefusal}
        navigation={
          <WorkspaceNavigation
            surfaces={surfaces}
            homeActive={homeActive}
            activateApplication={activateApplication}
          />
        }
      >
        {surfaces.map((surface) => (
          <SurfacePanel
            key={surface.id}
            surface={surface}
            active={surface.id === current.id}
            routes={routes}
            activateApplication={activateApplication}
            onWarning={(warning) => {
              if (warning) warnings.current.set(surface.id, warning);
              else warnings.current.delete(surface.id);
            }}
          />
        ))}
      </SessionLayout>
    </LocalFoldersProvider>
  );
}

function SurfacePanel({
  surface,
  active,
  routes,
  activateApplication,
  onWarning
}: {
  surface: Surface;
  active: boolean;
  routes: RouteObject[];
  activateApplication: (id: string, fallback: string) => void;
  onWarning: (warning: string | undefined) => void;
}) {
  useInterfaceLanguage();
  const [titlebarElement, setTitlebarElement] = useState<HTMLDivElement | null>(null);
  const compactViewport = useCompactViewport();
  const home = surface.id === 'home';
  const resources = ['files', 'highlights', 'knowledge', 'memory'].includes(surface.id);
  const content = (
    <>
      {!home && <div className="unified-page-toolbar" ref={setTitlebarElement} />}
      <div className="unified-surface-content">
        <PageErrorBoundary
          resetKey={surface.location.key}
          collectLoadFailures={!home && surface.id !== 'session'}
          pageLabel={
            home ? interfaceCopy('会话') : (surface.application?.name ?? interfaceCopy('当前页面'))
          }
        >
          <Suspense
            fallback={
              <StatusNotice as="p" tone="loading" className="unified-loading" role="status">
                {interfaceCopy('正在打开…')}
              </StatusNotice>
            }
          >
            {home ? (
              <DesktopHome unified />
            ) : (
              <RouteContent routes={routes} location={surface.location} />
            )}
          </Suspense>
        </PageErrorBoundary>
      </div>
    </>
  );
  return (
    <section
      className="unified-surface"
      hidden={!active}
      aria-label={home ? interfaceCopy('会话') : surface.application?.name}
    >
      <Activity mode={active ? 'visible' : 'hidden'}>
        <DesktopWindowProvider
          value={{
            embedded: true,
            navigationProvided: true,
            capabilityNavigationProvided: !compactViewport,
            titlebarElement,
            foreground: active,
            activateApplication,
            setCloseWarning: onWarning,
            preservesDestination: (pathname, search) =>
              isDesktopHome({ pathname, search }) ||
              (Boolean(matchRoutes(routes, pathname)) &&
                applicationForLocation({ pathname, search }).id !== surface.id)
          }}
        >
          {resources ? (
            <MaterialHistory>
              <div className="materials-shell">
                {compactViewport ? (
                  <MaterialsMobileHead
                    current={materialSection(surface.location.pathname, surface.location.search)}
                  />
                ) : (
                  <MaterialsNavigation
                    current={materialSection(surface.location.pathname, surface.location.search)}
                  />
                )}
                <div className="materials-shell-main">{content}</div>
              </div>
            </MaterialHistory>
          ) : (
            content
          )}
        </DesktopWindowProvider>
      </Activity>
    </section>
  );
}
