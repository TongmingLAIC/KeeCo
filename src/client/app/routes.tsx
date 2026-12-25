import { applicationCatalog } from '../shared/applications/catalog';
import { ContentState } from '@keeco/components/basic/ContentState';
import { PageErrorBoundary, RouteErrorBoundary } from '@keeco/components/basic/errors';
import { useAuth } from '@keeco/shared/auth/core';
import { BrandingProvider } from '@keeco/shared/branding/provider';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { lazy, useEffect, type ComponentType, type ReactNode } from 'react';
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
  useRoutes,
  useSearchParams,
  type RouteObject
} from 'react-router-dom';
import { adminRouteChildren } from '../admin/routes';
import { consoleMounts } from './plugins/consoleMounts';
import { canonicalAdminPathname } from '@keeco/shared/menu/consoleRoutes';
import { DebugConversationProvider, ResourcesCenter, pluginPageRoute } from './plugins/pageRoutes';
import {
  discoverContributions,
  optionalContribution,
  uniqueEntries
} from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute, RouteLoader } from '@keeco/shared/pluginUI/routes';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { hostNavigateEvent } from '@keeco/shared/pluginUI/hostNavigate';
import { hasWebConsoleEntry, useManagementSurface } from '@keeco/shared/auth/managementSurface';
import { StartupScreen } from './StartupScreen';
import {
  appLayoutRoute,
  capabilitiesRoute,
  desktopHomeRoute,
  desktopWorkspaceRoute,
  sessionLayoutRoute,
  sessionPageRoute,
  preloadSessionRoute,
  workspacePage
} from './session/preloadSessionRoute';
import { isDesktopHome } from '@keeco/shared/menu/homeDevice';
import { legacyManagementSurfaceHref } from './adminConsoleRedirect';
import {
  marketModelsPath,
  marketPathForTab,
  marketplaceTabFromKey,
  marketPluginDetailPath,
  marketPluginsPath,
  marketSkillDetailPath,
  marketSkillsPath,
  marketWorkflowsPath
} from '../shared/menu/marketRoutes';
import { SettingsCenter } from './settings/SettingsCenter';
import { isSettingsManagedPath } from './settings/settingsNavigation';
import { SettingsPanelGate } from './settings/settingsPanelRoute';
import { profileRoutes } from './settings/profileRoutes';
const ManagementCredentialBoundary = lazy(() =>
  import('@keeco/components/advanced/auth/ManagementCredentialBoundary').then((m) => ({
    default: m.ManagementCredentialBoundary
  }))
);
const ManagementSurfaceBoundary = lazy(() =>
  import('@keeco/components/advanced/auth/ManagementSurfaceBoundary').then((m) => ({
    default: m.ManagementSurfaceBoundary
  }))
);
const AuthProcessingPage = lazy(() =>
  import('@keeco/components/advanced/auth/AuthProcessingPage').then((m) => ({
    default: m.AuthProcessingPage
  }))
);
const AppLayout = appLayoutRoute.Component;
const SessionLayout = sessionLayoutRoute.Component;
const SessionPage = sessionPageRoute.Component;
const LoginPage = lazy(() => import('./pages/login/LoginPage'));
const LoginTransitionPage = lazy(() => import('./pages/login/LoginTransitionPage'));
const LegacySessionRedirect = lazy(() => import('./session/LegacySessionRedirect'));
const DesktopHomePage = lazy(() => import('./desktop/DesktopHomePage'));
const HighlightsPage = lazy(() => import('./pages/highlights/HighlightsPage'));
const filesRoute = workspacePage(() => import('./pages/FilesPage'));
const EnterpriseConsentPage = lazy(() => import('./pages/EnterpriseConsentPage'));
const ModelSettingsPage = lazy(() => import('./settings/ModelSettingsPage'));
const MobileDeviceData = lazy(() => import('./settings/MobileDeviceData'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const managementShell = optionalContribution<RouteLoader>(
  'route.managementShell',
  import.meta.glob(
    '../../../packages/plugins/src/modules/**/client/contributions/route.managementShell.ts',
    { eager: true, import: 'default' }
  )
);
const AdminApp = managementShell ? lazy(managementShell) : null;
const WelcomePage = lazy(() => import('./onboarding/WelcomePage'));

const sessionEntry = discoverContributions<ComponentType<{ children: ReactNode }>>(
  'route.sessionEntry',
  import.meta.glob(
    '../../../packages/plugins/src/modules/**/client/contributions/route.sessionEntry.ts',
    { eager: true, import: 'default' }
  )
).reduceRight<ReactNode>((child, Entry) => <Entry>{child}</Entry>, <SessionPage />);

const pages = discoverContributions<PluginPageRoute[]>(
  'route.pages',
  import.meta.glob('../../../packages/plugins/src/modules/**/client/contributions/route.pages.ts', {
    eager: true,
    import: 'default'
  })
);
const pluginRoutes: Record<NonNullable<PluginPageRoute['mount']>, RouteObject[]> = {
  workspace: [],
  standalone: [],
  session: []
};
for (const page of pages.flat()) {
  const mount = page.mount ?? 'workspace';
  const route = pluginPageRoute(page);
  for (const path of typeof page.path === 'string' ? [page.path] : page.path) {
    const fullPath = (mount === 'session' ? '/session/' + path : path).toLowerCase();
    if (
      !(mount === 'session' ? /^[a-z]/i : /^\/[a-z]/i).test(path) ||
      /[?#\\]|\/\/|\.\.|\/$/.test(path) ||
      /^\/(?:login|auth|admin|welcome|applications)(?:\/|$)/.test(fullPath) ||
      (mount !== 'session' && /^\/session(?:\/|$)/.test(fullPath)) ||
      consoleMounts.some(({ paths }) =>
        paths.some((prefix) => fullPath === prefix || fullPath.startsWith(prefix + '/'))
      )
    )
      throw new Error('Invalid plugin route: ' + path);
    pluginRoutes[mount].push({ ...route, path });
  }
}

const applicationPageRoutes: RouteObject[] = [
  // The unified workspace is the home surface; /desktop remains an alias.
  ...['/', '/desktop'].map((path): RouteObject => ({
    path,
    element: <DesktopHomePage />,
    loader: ({ request }) => {
      if (isDesktopHome(new URL(request.url))) desktopHomeRoute.warm();
      return null;
    }
  })),
  { path: '/agent', element: <LegacySessionRedirect /> },
  {
    path: '/session',
    element: <SessionLayout />,
    children: [
      { index: true, element: sessionEntry },
      ...pluginRoutes.session,
      { path: ':sessionId', loader: preloadSessionRoute, element: <SessionPage /> }
    ]
  },
  ...pluginRoutes.workspace,
  { path: '/market', ...capabilitiesRoute },
  { path: '/market/agents', ...capabilitiesRoute },
  { path: '/market/models/detail', element: <Navigate to="/market/models" replace /> },
  { path: marketModelsPath, ...capabilitiesRoute },
  { path: '/market/skills', ...capabilitiesRoute },
  { path: '/market/genui', element: <Navigate to="/settings" replace /> },
  { path: marketWorkflowsPath, ...capabilitiesRoute },
  { path: marketPluginsPath, ...capabilitiesRoute },
  { path: marketPluginDetailPath, element: <Navigate to="/market/plugins" replace /> },
  { path: marketSkillDetailPath, element: <Navigate to="/market/skills" replace /> },
  { path: '/market/:section', ...capabilitiesRoute },
  { path: '/aaas', element: <LegacyAgentCatalogRedirect /> },
  { path: '/maas', element: <Navigate to={marketModelsPath} replace /> },
  { path: '/plugins', element: <Navigate to={marketPluginsPath} replace /> },
  { path: '/skills', element: <Navigate to={marketSkillsPath} replace /> },
  {
    path: '/files',
    loader: filesRoute.loader,
    element: (
      <ResourcesCenter>
        <filesRoute.Component />
      </ResourcesCenter>
    )
  },
  {
    path: '/highlights',
    element: (
      <ResourcesCenter>
        <HighlightsPage />
      </ResourcesCenter>
    )
  },
  { path: '/settings', element: <SettingsPage /> },
  { path: '/settings/capabilities/:category', ...capabilitiesRoute },
  { path: '/settings/models', element: <ModelSettingsPage /> },
  { path: '/settings/device-data', element: <MobileDeviceData /> }
];

uniqueEntries(
  'route.pages',
  [
    ...applicationPageRoutes,
    ...pluginRoutes.standalone,
    ...pluginRoutes.session.map((route) => ({ path: '/session/' + route.path }))
  ].map((route) => [route.path!.toLowerCase().replace(/:[^/]+/g, ':'), route] as const)
);
export const applicationRoutes = applicationPageRoutes;

// The catalog panels render on their own private routers; their cards hand
// /session launches (trial prompts, skill references) to the host through
// this bridge.
function HostNavigateBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    window.__keecoHostNavigateBridge = true;
    const open = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as { to?: unknown; state?: unknown } | undefined;
      if (typeof detail?.to === 'string') navigate(detail.to, { state: detail.state });
    };
    window.addEventListener(hostNavigateEvent, open);
    return () => {
      window.removeEventListener(hostNavigateEvent, open);
      delete window.__keecoHostNavigateBridge;
    };
  }, [navigate]);
  return null;
}

// Historical /?cid and /agent translate to the same neutral Session entry.
// Home is mounted by DesktopWorkspace, outside these routes.
// Retired launcher links return to the unified home and its direct navigation.
const legacyApplicationsRoute: RouteObject = {
  path: '/applications',
  element: <Navigate to="/" replace />
};
const windowRoutes: RouteObject[] = [
  legacyApplicationsRoute,
  {
    element: <AppLayout />,
    children: [
      ...applicationRoutes
        .filter((route) => !isSettingsManagedPath(route.path ?? ''))
        .map((route) =>
          route.path === '/' ? { ...route, element: <LegacySessionRedirect /> } : route
        ),
      {
        element: (
          <SettingsPanelGate>
            <SettingsCenter>
              <Outlet />
            </SettingsCenter>
          </SettingsPanelGate>
        ),
        children: [
          ...applicationRoutes.filter((route) => isSettingsManagedPath(route.path ?? '')),
          ...profileRoutes
        ]
      }
    ]
  }
];

const workspaceRoute: RouteObject = {
  handle: { surface: 'app' },
  loader: desktopWorkspaceRoute.preload,
  element: <desktopWorkspaceRoute.Component routes={windowRoutes} />,
  children: [...applicationRoutes, legacyApplicationsRoute, ...profileRoutes]
};

export const router = createBrowserRouter([
  {
    element: (
      <>
        <HostNavigateBridge />
        <Outlet />
      </>
    ),
    children: [
      {
        lazy: { Component: async () => (await import('./ApplicationRoot')).default },
        errorElement: <RouteErrorBoundary />,
        hydrateFallbackElement: <StartupScreen />,
        children: [
          // Standalone plugin pages (device authorization, agent cards,
          // connection results) mount through the route.pages contributions.
          ...pluginRoutes.standalone,
          { path: '/enterprise/authorizations', element: <EnterpriseConsentPage /> },
          { path: '/welcome', element: <WelcomePage /> },
          { path: '/login', element: <LoginPage /> },
          { path: '/login/continue', element: <LoginTransitionPage /> },
          { path: '/auth/processing', element: <AuthProcessingPage /> },
          { path: '/auth/callback', element: <AuthProcessingPage /> },
          { path: '/auth/callback/:provider', element: <AuthProcessingPage /> },
          { path: '/admin/*', element: <LegacyManagementSurfaceRedirect /> },
          {
            handle: { surface: 'management' },
            element: (
              <ManagementSurfaceBoundary>
                <WebConsoleCredentials />
              </ManagementSurfaceBoundary>
            ),
            children: [
              { path: '/admin', element: <ManagementLanding /> },
              {
                element: (
                  <BrandingProvider app="admin">
                    <DebugConversationProvider>
                      {AdminApp ? <AdminApp /> : null}
                    </DebugConversationProvider>
                  </BrandingProvider>
                ),
                children: adminRouteChildren
              }
            ]
          },
          ...['memory', 'experiences', 'materials'].map((section) => ({
            path: `/profile/${section}`,
            element: <Navigate to="/memory/personal" replace />
          })),
          {
            path: '/profile/models',
            element: <Navigate to="/profile" replace />
          },
          {
            path: '/profile/channels',
            element: <Navigate to="/settings" replace />
          },
          {
            path: '/profile/security',
            element: <Navigate to="/settings?section=account" replace />
          },
          {
            path: '/profile/notifications',
            element: <Navigate to="/notifications" replace />
          },
          workspaceRoute
        ]
      }
    ]
  }
]);

function ManagementLanding() {
  const { user } = useAuth();
  const { search, hash } = useLocation();
  const params = new URLSearchParams(search);
  if (user?.tenantId) params.set('tid', user.tenantId);
  else params.delete('tid');
  return (
    <Navigate
      to={{ pathname: user?.tenantId ? '/tenant' : '/center', search: params.toString(), hash }}
      replace
    />
  );
}

function ManagementEntryWorkspace() {
  return useRoutes([workspaceRoute], '/');
}

function WebConsoleCredentials() {
  const { pathname, search } = useLocation();
  // A platform operator may inspect a specific enterprise via a scoped deep link.
  const canonicalPath = canonicalAdminPathname(pathname);
  const scope = canonicalPath.startsWith('/center')
    ? 'platform'
    : canonicalPath.startsWith('/tenant')
      ? 'tenant'
      : undefined;
  const requestedTenant =
    scope === 'tenant' ? (new URLSearchParams(search).get('tid') ?? undefined) : undefined;
  const { user } = useAuth();
  const mount = consoleMounts.find((item) =>
    item.paths.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
  );
  if (mount?.installationScope === 'enterprise' && !hasWebConsoleEntry(user)) {
    return (
      <Navigate
        replace
        to={capabilityHref(new URLSearchParams(), { plugin: mount.packageKey }, '/market/plugins')}
      />
    );
  }
  return (
    <ManagementCredentialBoundary
      key={user?.accountId}
      scope={scope}
      marketPackageKey={mount?.packageKey}
      requestedTenant={requestedTenant}
      toolbarInShell
      chooseManagementScope={pathname === '/admin' || pathname === '/admin/'}
      entryBackdrop={
        <PageErrorBoundary loadingScope="module">
          <ManagementEntryWorkspace />
        </PageErrorBoundary>
      }
    >
      <Outlet />
    </ManagementCredentialBoundary>
  );
}

function LegacyAgentCatalogRedirect() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [params] = useSearchParams();
  return <Navigate to={marketPathForTab(marketplaceTabFromKey(params.get('tab')))} replace />;
}

function LegacyManagementSurfaceRedirect() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const managementEnabled = useManagementSurface();
  const location = useLocation();
  const destination = legacyManagementSurfaceHref(location);

  useEffect(() => {
    if (managementEnabled) window.location.replace(destination);
  }, [destination, managementEnabled]);

  return managementEnabled ? null : (
    <ContentState
      layout="fill"
      title={interfaceCopy('当前入口不可用。')}
      actions={<a href="/">{interfaceCopy('返回首页')}</a>}
    />
  );
}

// 切换功能时的导航预热：悬停/聚焦侧栏入口即提前取回目标页面的路由模块，
// 点击时目标 surface 直接同步渲染；页面内数据读取交给骨架与局部加载态，
// 不再出现整面加载遮罩（SurfacePanel 的 loadingScope 已固定为 'module'）。
// Warm handles for surfaces mounted through route.pages contributions: the
// handle only preloads the module, the plugin contribution owns the route.
const automationPage = workspacePage(() =>
  import('../../../packages/plugins/src/modules/automation/client/AutomationPage')
);
const projectsRoute = workspacePage(() =>
  import('../../../packages/plugins/src/modules/projects/client/pages/ProjectsPage')
);
const knowledgeRoute = workspacePage(() =>
  import('../../../packages/plugins/src/modules/knowledge/client/KnowledgeHubPage')
);
const keeRoute = workspacePage(() =>
  import('../../../packages/plugins/src/modules/kee/client/KeeWorkspace')
);
const warmEntryModules: Array<[string, () => void]> = [
  ['/market', () => capabilitiesRoute.warm()],
  ['/automations', () => automationPage.warm()],
  ['/projects', () => projectsRoute.warm()],
  ['/knowledge', () => knowledgeRoute.warm()],
  ['/files', () => filesRoute.warm()],
  [applicationCatalog.kee.href, () => keeRoute.warm()]
];

export function warmWorkspaceRoute(href: string): void {
  const hit = warmEntryModules.find(
    ([prefix]) => href === prefix || href.startsWith(prefix + '/') || href.startsWith(prefix + '?')
  );
  hit?.[1]();
}
