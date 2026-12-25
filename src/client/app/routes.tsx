import { MemoryWorkspaceSurface } from '@keeco/plugins/memory/client/marketRoute';
import { applicationCatalog } from '../shared/applications/catalog';
import { ContentState } from '@keeco/components/basic/ContentState';
import { PageErrorBoundary, RouteErrorBoundary } from '@keeco/components/basic/errors';
import { RequireAnyPermission } from '@keeco/components/advanced/auth/RequireAnyPermission';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { useAuth } from '@keeco/shared/auth/core';
import { BrandingProvider } from '@keeco/shared/branding/provider';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { lazy, useEffect, type ReactNode } from 'react';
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
import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { hostNavigateEvent } from '@keeco/shared/pluginUI/hostNavigate';
import { hasWebConsoleEntry, useManagementSurface } from '@keeco/shared/auth/managementSurface';
import { StartupScreen } from './StartupScreen';
import {
  appLayoutRoute,
  desktopHomeRoute,
  desktopWorkspaceRoute,
  sessionLayoutRoute,
  sessionPageRoute,
  preloadSessionRoute,
  workspacePage
} from './session/preloadSessionRoute';
import { isDesktopHome } from './desktop/isDesktopHome';
import { legacyManagementSurfaceHref } from './adminConsoleRedirect';
import { automationTemplateById } from '@keeco/plugins/automation/client/automationTemplates';
import { starmapPath } from '@keeco/plugins/starmap/client';
import { collaborationPurposePath } from './pages/collaborationPurpose';
import {
  marketAgentEditorPath,
  marketModelsPath,
  marketPathForTab,
  marketplaceTabFromKey,
  marketPluginDetailPath,
  marketPluginsPath,
  marketSkillDetailPath,
  marketSkillsPath,
  marketWorkflowEditorPath,
  marketWorkflowsPath
} from '../shared/menu/marketRoutes';
import { LegacyAuthorizationsRedirect } from './pages/LegacyAuthorizationsRedirect';
import { SettingsCenter } from './settings/SettingsCenter';
import { isSettingsManagedPath } from './settings/settingsNavigation';
import { SettingsPanelGate } from './settings/settingsPanelRoute';
import { profileRoutes } from './settings/profileRoutes';
import { ProjectSessionEntry } from './session/ProjectSessionEntry';

const ResourcesCenter = lazy(() =>
  import('./workspace/ResourcesCenter').then((m) => ({ default: m.ResourcesCenter }))
);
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
const PermissionActivityRoute = lazy(() => import('./permissions/PermissionActivityRoute'));
const AppLayout = appLayoutRoute.Component;
const SessionLayout = sessionLayoutRoute.Component;
const SessionPage = sessionPageRoute.Component;
const MeetingAgendaPage = lazy(() =>
  import('@keeco/plugins/agenda/client').then((module) => ({
    default: module.MeetingAgendaSurface
  }))
);
const LoginPage = lazy(() => import('./pages/login/LoginPage'));
const AgentCardPage = lazy(() => import('./pages/AgentCardPage'));
const LoginTransitionPage = lazy(() => import('./pages/login/LoginTransitionPage'));
const LegacySessionRedirect = lazy(() => import('./session/LegacySessionRedirect'));
const LegacyAgentLaunchRedirect = lazy(() => import('./pages/LegacyAgentLaunchRedirect'));
const DesktopHomePage = lazy(() => import('./desktop/DesktopHomePage'));
const automationPage = workspacePage(() => import('./pages/AutomationPage'));
const automationRoute = {
  loader: automationPage.loader,
  element: (
    <AccountPage title="自动化任务">
      <automationPage.Component />
    </AccountPage>
  )
};
const StarmapPage = lazy(() => import('./pages/StarmapPage'));
const projectsRoute = workspacePage(() => import('./session/ProjectsPage'));
const capabilitiesRoute = workspacePage(() => import('./pages/CapabilitiesPage'));
const MarketAuthoringPage = lazy(() => import('./pages/MarketAuthoringPage'));
const AgentWorkspacePage = lazy(() => import('./pages/AgentWorkspacePage'));
const AssetConversionPage = lazy(() => import('./pages/AssetConversionPage'));

function AccountPage({ title, children }: { title: string; children: ReactNode }) {
  useInterfaceLanguage();
  const { status } = useAuth();
  if (status === 'unauthenticated')
    return (
      <GuestAccessEmpty description={interfaceCopy(title)} hint={interfaceCopy('登录后查看')} />
    );
  return children;
}

function LegacyCapabilityDetail({ kind }: { kind: 'agent' | 'workflow' }) {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  const target =
    kind === 'workflow' && !params.has('plugin') && id
      ? marketWorkflowEditorPath + '?' + new URLSearchParams({ id })
      : (kind === 'agent' ? '/market/agents' : marketWorkflowsPath) + location.search;
  return <Navigate to={target} replace state={location.state} />;
}

function MemoryCatalogRoute() {
  return (
    <ResourcesCenter>
      <MemoryWorkspaceSurface />
    </ResourcesCenter>
  );
}

const keeRoute = workspacePage(() => import('./desktop/KeeWorkspace'));
const HighlightsPage = lazy(() => import('./pages/highlights/HighlightsPage'));
const knowledgeRoute = workspacePage(() => import('./pages/knowledge/KnowledgeHubPage'));
const filesRoute = workspacePage(() => import('./pages/FilesPage'));
const WhiteboardsPage = lazy(() => import('./pages/WhiteboardsPage'));
const MeetingRecordsPage = lazy(() => import('@keeco/plugins/meeting/client/MeetingRecordsPage'));
const ConnectedDataPage = lazy(() => import('@keeco/plugins/data/client/ConnectedDataPage'));
const PersonalContactsPage = lazy(
  () => import('@keeco/plugins/directory/client/PersonalContactsPage')
);
const CodingAgentPage = lazy(() => import('@keeco/plugins/external-agents/client/CodingAgentPage'));
const DeviceAuthorizationPage = lazy(
  () => import('@keeco/plugins/connections/client/DeviceAuthorizationPage')
);
const EnterpriseConsentPage = lazy(() => import('./pages/EnterpriseConsentPage'));
const ModelSettingsPage = lazy(() => import('./settings/ModelSettingsPage'));
const MobileDeviceData = lazy(() => import('./settings/MobileDeviceData'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage'));
const MattersPage = lazy(() => import('@keeco/plugins/work-management/client/MattersPage'));
const MatterPage = lazy(() => import('./pages/MatterHistoryPage'));
const AdminApp = lazy(() => import('@keeco/plugins/console-ui/client'));
const SessionAgentDebugConversation = lazy(() => import('./session/SessionAgentDebugConversation'));
const WelcomePage = lazy(() => import('./onboarding/WelcomePage'));
// 2026-10-30 身份、设备与连接器的插件设计 §6/§8：授权回跳结果页。
const ConnectionsResultPage = lazy(() => import('./pages/ConnectionsResultPage'));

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
      {
        index: true,
        element: (
          <ProjectSessionEntry>
            <SessionPage />
          </ProjectSessionEntry>
        )
      },
      { path: 'agenda', element: <MeetingAgendaPage /> },
      { path: ':sessionId', loader: preloadSessionRoute, element: <SessionPage /> }
    ]
  },
  {
    path: '/kee',
    element: <SessionLayout />,
    children: [
      {
        index: true,
        element: (
          <keeRoute.Component
            session={(id, conversation) => (
              <SessionPage sessionId={id} embeddedConversation={conversation} />
            )}
          />
        ),
        loader: keeRoute.loader
      }
    ]
  },
  { path: '/matters', element: <MattersPage /> },
  {
    path: '/contacts',
    element: (
      <AccountPage title="我的联系人">
        <PersonalContactsPage />
      </AccountPage>
    )
  },
  { path: '/projects', ...projectsRoute },
  { path: '/matter', element: <MatterPage /> },
  { path: '/automations', ...automationRoute },
  {
    path: starmapPath,
    element: (
      <AccountPage title="KeeCo 织星">
        <StarmapPage />
      </AccountPage>
    )
  },
  { path: '/automations/new', ...automationRoute },
  { path: '/automations/edit', ...automationRoute },
  // 2026-11 自动化设计：任务详情页。静态段 new/edit 优先，UUID 段落在此匹配。
  { path: '/automations/:taskId', ...automationRoute },
  { path: '/automations/create/*', element: <LegacyAutomationConversationRedirect /> },
  { path: '/market', ...capabilitiesRoute },
  { path: '/market/agents', ...capabilitiesRoute },
  { path: '/market/agents/detail', element: <LegacyCapabilityDetail kind="agent" /> },
  { path: '/market/workflows/detail', element: <LegacyCapabilityDetail kind="workflow" /> },
  { path: '/market/models/detail', element: <Navigate to="/market/models" replace /> },
  { path: marketModelsPath, ...capabilitiesRoute },
  { path: '/market/skills', ...capabilitiesRoute },
  { path: '/market/genui', element: <Navigate to="/settings" replace /> },
  { path: marketWorkflowsPath, ...capabilitiesRoute },
  { path: marketPluginsPath, ...capabilitiesRoute },
  { path: marketPluginDetailPath, element: <Navigate to="/market/plugins" replace /> },
  { path: marketSkillDetailPath, element: <Navigate to="/market/skills" replace /> },
  { path: '/market/:section', ...capabilitiesRoute },
  {
    path: marketAgentEditorPath,
    element: (
      <RequireAnyPermission perms={['agent.manage']}>
        <MarketAuthoringPage kind="studio" />
      </RequireAnyPermission>
    )
  },
  {
    path: marketWorkflowEditorPath,
    element: (
      <RequireAnyPermission perms={['workflow.author', 'agent.manage']}>
        <MarketAuthoringPage kind="workflow" />
      </RequireAnyPermission>
    )
  },
  { path: '/market/agents/launch', element: <LegacyAgentLaunchRedirect /> },
  { path: '/market/agents/launch/:agentId', element: <LegacyAgentLaunchRedirect /> },
  { path: '/aaas', element: <LegacyAgentCatalogRedirect /> },
  { path: '/aaas/launch', element: <LegacyAgentLaunchRedirect /> },
  { path: '/workspace', element: <AgentWorkspacePage /> },
  { path: '/maas', element: <Navigate to={marketModelsPath} replace /> },
  { path: '/maas/coding-agent', element: <CodingAgentPage /> },
  { path: '/plugins', element: <Navigate to={marketPluginsPath} replace /> },
  { path: '/skills', element: <Navigate to={marketSkillsPath} replace /> },
  {
    path: '/knowledge',
    loader: knowledgeRoute.loader,
    element: (
      <ResourcesCenter>
        <knowledgeRoute.Component />
      </ResourcesCenter>
    )
  },
  { path: '/whiteboards', element: <WhiteboardsPage /> },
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
    path: '/files/meetings',
    element: (
      <ResourcesCenter>
        <AccountPage title="会议记录">
          <MeetingRecordsPage />
        </AccountPage>
      </ResourcesCenter>
    )
  },
  {
    path: '/files/sources',
    element: (
      <ResourcesCenter>
        <AccountPage title="已接入资料">
          <ConnectedDataPage />
        </AccountPage>
      </ResourcesCenter>
    )
  },
  { path: '/memory', element: <Navigate to="/memory/personal" replace /> },
  {
    path: '/memory/personal',
    element: <MemoryCatalogRoute />
  },
  {
    path: '/memory/team',
    element: <Navigate to="/memory/personal?section=team" replace />
  },
  { path: '/memory/agent', element: <Navigate to="/memory/personal?section=agent" replace /> },
  {
    path: '/memory/global',
    element: <Navigate to="/memory/personal?section=global" replace />
  },
  {
    path: '/highlights',
    element: (
      <ResourcesCenter>
        <HighlightsPage />
      </ResourcesCenter>
    )
  },
  { path: '/asset-conversion', element: <AssetConversionPage /> },
  { path: '/asset-conversion/create', element: <AssetConversionPage /> },
  { path: '/notifications', element: <NotificationsPage /> },
  {
    path: '/permission-control',
    element: (
      <AccountPage title="权限许可">
        <PermissionActivityRoute />
      </AccountPage>
    )
  },
  { path: '/authorizations', element: <LegacyAuthorizationsRedirect /> },
  { path: '/settings/authorizations', element: <LegacyAuthorizationsRedirect /> },
  { path: '/settings', element: <SettingsPage /> },
  { path: '/settings/capabilities/:category', ...capabilitiesRoute },
  { path: '/settings/models', element: <ModelSettingsPage /> },
  { path: '/settings/device-data', element: <MobileDeviceData /> }
];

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
          { path: '/device/authorize', element: <DeviceAuthorizationPage /> },
          { path: '/agent-cards/:agentId', element: <AgentCardPage /> },
          { path: '/connections/result', element: <ConnectionsResultPage /> },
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
                    <AgentDebugConversationContext.Provider value={SessionAgentDebugConversation}>
                      <AdminApp />
                    </AgentDebugConversationContext.Provider>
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
  if (mount?.key === 'tenant-console' && !hasWebConsoleEntry(user)) {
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

function LegacyAutomationConversationRedirect() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { '*': routeSuffix } = useParams<'*'>();
  const [params] = useSearchParams();
  const [routeKind, routeValue] = routeSuffix?.split('/') ?? [];
  const cid =
    (routeKind === 'session' ? routeValue?.trim() : undefined) || params.get('cid')?.trim();
  const template = routeKind === 'template' ? automationTemplateById(routeValue) : undefined;
  return (
    <Navigate
      to={collaborationPurposePath('automation', cid)}
      replace
      state={template ? { initialPrompt: template.prompt } : undefined}
    />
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
