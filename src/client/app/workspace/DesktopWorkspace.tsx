import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Activity, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Link,
  matchRoutes,
  useLocation,
  useNavigate,
  useRoutes,
  type Location,
  type RouteObject
} from 'react-router-dom';
import { ContentState, OverlayLifecycleContext, PageErrorBoundary } from '@keeco/components/basic';
import { DesktopWindowProvider } from '@keeco/components/advanced/DesktopWindowContext';
import { useAuth } from '@keeco/shared/auth';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { hasManagementSurface } from '@keeco/shared/auth/managementSurface';
import { isDesktopHome } from '../desktop/isDesktopHome';
import { menuAccountKey, rememberLastPage } from './menu/preferences';
import { registryForScopes, type MenuRegistry } from './menu/registry';
import {
  normalizeManagementPathname,
  resolveManagementRoute,
  scopeOfPathname
} from './menu/resolve';
import SessionLayout from '../session/SessionLayout';
import { HomeSessionOpeningContext } from '../session/HomeSessionOpening';
import { desktopHomeRoute } from '../session/preloadSessionRoute';
import { applicationForLocation, type DesktopApplication } from './applications';
import { WorkspaceMainTabsProvider } from './WorkspaceMainTabs';
import { ToolPanel, ToolPanelProvider } from './ToolPanel';
import { WorkspaceNavigation } from './WorkspaceNavigation';
import { WorkspaceSidebarProvider, useWorkspaceSidebar } from './WorkspaceSidebarContext';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { MaterialsMobileHead, MaterialsNavigation, MaterialHistory } from './MaterialsNavigation';
import { fileSections, materialSection } from './materialSections';
import { LocalFoldersProvider } from './LocalFolders';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import './UnifiedWorkspace.css';

interface Surface {
  id: string;
  application?: DesktopApplication;
  location: Location;
}
const DesktopHome = desktopHomeRoute.Component;
function surfaceFor(location: Location, registry: MenuRegistry): Surface {
  if (isDesktopHome(location)) return { id: 'home', location };
  const application = applicationForLocation(location, registry);
  if (
    application.id === 'session' &&
    scopeOfPathname(normalizeManagementPathname(location.pathname) ?? '')
  )
    return { id: 'management', location };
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
    <WorkspaceSidebarProvider
      key={`${authSubjectId(user) ?? user?.id}:${user?.tenantId}:${managementEnabled}`}
    >
      <WorkspaceHost {...props} />
    </WorkspaceSidebarProvider>
  );
}

function WorkspaceHost({ routes }: { routes: RouteObject[] }) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const scope = scopeOfPathname(normalizeManagementPathname(location.pathname) ?? '');
  const { scopes } = useManagementScopes(user, scope === 'tenant' || scope === 'platform');
  const tenantId =
    scope === 'platform' ? '' : new URLSearchParams(location.search).get('tid') || undefined;
  const registry = useMemo(() => registryForScopes(scopes, tenantId), [scopes, tenantId]);
  const current = surfaceFor(location, registry);
  const homeActive = current.id === 'home' || current.id === 'session';
  const [opening, setOpening] = useState<{
    sourceKey: string;
    sessionId: string;
    text: string;
  }>();
  const openingDestination =
    opening && current.id === 'session' && location.pathname === `/session/${opening.sessionId}`
      ? opening
      : undefined;
  const openingFromHome = opening && current.id === 'home' && opening.sourceKey === location.key;
  if (opening && !openingFromHome && !openingDestination) setOpening(undefined);
  const beginOpening = useCallback(
    (sessionId: string, text: string) => setOpening({ sourceKey: location.key, sessionId, text }),
    [location.key]
  );
  const completeOpening = useCallback((sessionId: string) => {
    setOpening((pending) => (pending?.sessionId === sessionId ? undefined : pending));
  }, []);
  const homeSessionOpening = useMemo(
    () => ({ begin: beginOpening, complete: completeOpening }),
    [beginOpening, completeOpening]
  );
  const [surfaces, setSurfaces] = useState<Surface[]>(() => [current]);
  const [lastLocation, setLastLocation] = useState(location);
  const warnings = useRef(new Map<string, string>());
  if (
    lastLocation !== location ||
    !surfaces.some((item) => item.id === current.id && item.location === location)
  ) {
    setLastLocation(location);
    setSurfaces((previous) => [
      ...previous.filter(
        (item) =>
          item.id !== current.id &&
          item.id !== 'management' &&
          item.application?.scope !== 'platform' &&
          item.application?.scope !== 'tenant'
      ),
      current
    ]);
  }
  useEffect(() => {
    const managed = resolveManagementRoute(location.pathname, registry);
    if (managed)
      rememberLastPage(
        menuAccountKey(user),
        managed.applicationId,
        location.pathname + location.search
      );
  }, [location.pathname, location.search, user, registry]);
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
      <WorkspaceMainTabsProvider>
        <SessionLayout
          toolPanel={<ToolPanel />}
          historyAvailable={homeActive}
          historyVisited={surfaces.some(({ id }) => id === 'home' || id === 'session')}
          historyPersistent
          routeBackRefusal={routeBackRefusal}
          navigation={
            <WorkspaceNavigation
              surfaces={surfaces}
              homeActive={homeActive}
              activateApplication={activateApplication}
            />
          }
        >
          <HomeSessionOpeningContext.Provider value={homeSessionOpening}>
            {surfaces.map((surface) => (
              <SurfacePanel
                key={surface.id}
                registry={registry}
                surface={surface}
                active={surface.id === current.id}
                visible={openingDestination ? surface.id === 'home' : surface.id === current.id}
                openingText={
                  surface.id === 'home' && (openingFromHome || openingDestination)
                    ? opening?.text
                    : undefined
                }
                onOpenFailed={
                  surface.id === 'session' && openingDestination
                    ? () => completeOpening(openingDestination.sessionId)
                    : undefined
                }
                routes={routes}
                activateApplication={activateApplication}
                onWarning={(warning) => {
                  if (warning) warnings.current.set(surface.id, warning);
                  else warnings.current.delete(surface.id);
                }}
              />
            ))}
          </HomeSessionOpeningContext.Provider>
        </SessionLayout>
      </WorkspaceMainTabsProvider>
    </LocalFoldersProvider>
  );
}

function SurfacePanel({
  surface,
  registry,
  active,
  visible,
  openingText,
  onOpenFailed,
  routes,
  activateApplication,
  onWarning
}: {
  surface: Surface;
  registry: MenuRegistry;
  active: boolean;
  visible: boolean;
  openingText?: string | undefined;
  onOpenFailed?: (() => void) | undefined;
  routes: RouteObject[];
  activateApplication: (id: string, fallback: string) => void;
  onWarning: (warning: string | undefined) => void;
}) {
  useInterfaceLanguage();
  const [titlebarElement, setTitlebarElement] = useState<HTMLDivElement | null>(null);
  const { status } = useAuth();
  const compactViewport = useMobileForm();
  const area = surface.id === 'files' || surface.id === 'knowledge' ? surface.id : undefined;
  const materialsSidebar = useWorkspaceSidebar(area);
  const home = surface.id === 'home';
  const section = area && materialSection(surface.location.pathname, surface.location.search);
  const fileChrome =
    area === 'files' && !compactViewport && fileSections.some((item) => item.key === section);
  const showing = active || visible;
  const [overlay, setOverlay] = useState({ showing, generation: 0 });
  if (overlay.showing !== showing) {
    setOverlay({ showing, generation: overlay.generation + 1 });
  }
  const titlebar = !home && (
    <div
      className="unified-page-toolbar"
      data-file-chrome={(fileChrome && status === 'authenticated') || undefined}
      ref={setTitlebarElement}
    />
  );
  const content = (
    <>
      {titlebar}
      <div className="unified-surface-content">
        <PageErrorBoundary
          resetKey={surface.location.key}
          onError={onOpenFailed}
          collectLoadFailures={!home && surface.id !== 'session'}
          loadingScope={home || surface.id === 'session' ? 'module' : 'initial'}
          pageLabel={
            home ? interfaceCopy('会话') : (surface.application?.name ?? interfaceCopy('当前页面'))
          }
        >
          {status === 'loading' ? (
            <ContentState layout="fill" busy title={interfaceCopy('加载中')} />
          ) : home ? (
            <DesktopHome unified background={!visible} openingText={openingText} />
          ) : (
            <RouteContent routes={routes} location={surface.location} />
          )}
        </PageErrorBoundary>
      </div>
    </>
  );
  const panel =
    area && section ? (
      <div className="materials-shell">
        {compactViewport ? (
          <MaterialsMobileHead area={area} current={section} />
        ) : (
          <MaterialsNavigation area={area} current={section} sidebar={materialsSidebar} />
        )}
        <div className="materials-shell-main">{content}</div>
      </div>
    ) : (
      content
    );
  return (
    <section
      className="unified-surface"
      hidden={!visible}
      aria-label={home ? interfaceCopy('会话') : surface.application?.name}
    >
      <OverlayLifecycleContext.Provider value={overlay.generation}>
        <Activity mode={showing ? 'visible' : 'hidden'}>
          <DesktopWindowProvider
            value={{
              embedded: true,
              navigationProvided: true,
              capabilityNavigationProvided: !compactViewport,
              titlebarElement,
              foreground: visible,
              activateApplication,
              setCloseWarning: onWarning,
              preservesDestination: (pathname, search) =>
                isDesktopHome({ pathname, search }) ||
                (Boolean(matchRoutes(routes, pathname)) &&
                  applicationForLocation({ pathname, search }, registry).id !== surface.id)
            }}
          >
            {area === 'files' ? <MaterialHistory>{panel}</MaterialHistory> : panel}
          </DesktopWindowProvider>
        </Activity>
      </OverlayLifecycleContext.Provider>
    </section>
  );
}
