import { legacyTenantSettingsTarget } from '../shared/menu/resolve';
import { lazy } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';
import { RequireAnyPermission } from '@keeco/components/advanced/auth/RequireAnyPermission';
import { RequirePermission } from '@keeco/components/advanced/auth/RequirePermission';
import { ExternalRedirect } from '@keeco/components/advanced/auth/ExternalRedirect';
import { useAdminRouteQuery, withRouteQuery } from './routing';

// Shells
const CenterLayout = lazy(() => import('./shells/CenterLayout'));
const TenantLayout = lazy(() => import('./shells/TenantLayout'));
const CenterLandingPage = lazy(() => import('./pages/center/CenterLandingPage'));

// Utilities
const ForbiddenPage = lazy(() => import('./pages/forbidden/ForbiddenPage'));

// Center
const TenantsPage = lazy(() => import('./pages/center/TenantsPage'));

const BrandingPage = lazy(() => import('./pages/center/BrandingPage'));
const LoginHostsPage = lazy(() => import('./pages/center/LoginHostsPage'));
const InstancesRuntimePage = lazy(() => import('./pages/center/InstancesRuntimePage'));
const PlatformUsagePage = lazy(() => import('./pages/center/PlatformUsagePage'));
const ModelSpecsPage = lazy(() => import('./pages/center/ModelSpecsPage'));

// Workspace
const OverviewPage = lazy(() => import('./pages/tenant/OverviewPage'));
const TenantTeamsPage = lazy(() => import('./pages/tenant/TeamsPage'));
const UserManagementPage = lazy(() => import('./pages/tenant/UserManagementPage'));
const LoginEventsPage = lazy(() => import('./pages/tenant/LoginEventsPage'));
const EndpointsPage = lazy(() => import('./pages/tenant/EndpointsPage'));
const ModelsPage = lazy(() => import('./pages/tenant/ModelsPage'));
const ModelCatalogCreatePage = lazy(() => import('./pages/tenant/ModelCatalogCreatePage'));
const TagsPage = lazy(() => import('./pages/tenant/TagsPage'));
const AgentCenterPage = lazy(() => import('./pages/tenant/AgentCenterPage'));
const AgentWorkbenchPage = lazy(() => import('./pages/tenant/agents/AgentWorkbenchPage'));
const AgentImportStudioPage = lazy(() => import('./pages/tenant/agents/AgentImportStudioPage'));
const WorkflowListPage = lazy(() => import('./pages/tenant/agents/WorkflowListPage'));
const SessionMonitorPage = lazy(() => import('./pages/tenant/agents/SessionMonitorPage'));
const AgentObservabilityPage = lazy(() => import('./pages/tenant/agents/AgentObservabilityPage'));
const PluginsPage = lazy(() => import('./pages/tenant/PluginsPage'));
const SkillsPage = lazy(() => import('./pages/tenant/SkillsPage'));
const CapabilityPolicyPage = lazy(() => import('./pages/tenant/CapabilityPolicyPage'));

const IdentityAuditPage = lazy(() => import('./pages/shared/IdentityAuditPage'));
const EnterpriseAuditPage = lazy(() => import('./pages/tenant/EnterpriseAuditPage'));
const ExchangeRatesPage = lazy(() => import('./pages/tenant/ExchangeRatesPage'));
const UsagePage = lazy(() => import('./pages/tenant/UsagePage'));
const QuotasPage = lazy(() => import('./pages/tenant/QuotasPage'));

const GatewayRequestTracesPage = lazy(() => import('./pages/tenant/GatewayRequestTracesPage'));
const TraceDetailPage = lazy(() => import('./pages/tenant/TraceDetailPage'));
const SpanDetailPage = lazy(() => import('./pages/tenant/SpanDetailPage'));
const GatewayRequestsRedirect = lazy(() => import('./pages/tenant/GatewayRequestsRedirect'));
const GatewaySecurityPolicyPage = lazy(() => import('./pages/tenant/GatewaySecurityPolicyPage'));
const ModelServicesPage = lazy(() => import('./pages/tenant/ModelServicesPage'));

const EnterpriseIntegrationPage = lazy(() => import('./pages/tenant/EnterpriseIntegrationPage'));

// WP12 步骤 5 运维页：交互资源（sandbox.read，与租户运维族同门）
const InteractionOpsPage = lazy(() => import('./pages/tenant/InteractionOpsPage'));

// 运维域暂不可用页（容量与调度 / 可观测与告警 / 运行事件追踪）
const PlatformSandboxesPage = lazy(() => import('./pages/ops/sandboxes/PlatformSandboxesPage'));

// Computer Use 权限引导页（slice ①：驱动 pin + TCC 活探测 + 授权指引）
const ComputerUseGuidePage = lazy(() => import('./pages/tenant/ComputerUseGuidePage'));

// 企业 attach 端点 / 企业共享设备（slice ②：A23 企业 overlay 配置页）
const EnterpriseStarmapPage = lazy(() => import('./pages/tenant/EnterpriseStarmapPage'));
const InteractionEndpointsPage = lazy(() => import('./pages/tenant/InteractionEndpointsPage'));
const InteractionDevicesPage = lazy(() => import('./pages/tenant/InteractionDevicesPage'));

// 节点配对引导页（slice ③：属主签发配对码 + 节点台账/凭据撤销）
const NodePairingGuidePage = lazy(() => import('./pages/tenant/NodePairingGuidePage'));

const SpeechRecognitionPage = lazy(() => import('./pages/tenant/SpeechRecognitionPage'));

export const centerPageRoutes: RouteObject[] = [
  {
    index: true,
    element: <CenterLandingPage />
  },
  {
    path: 'workspaces',
    element: (
      <RequirePermission perm="tenant.manage">
        <TenantsPage />
      </RequirePermission>
    )
  },
  { path: 'tenants', element: <Navigate to="../workspaces" replace /> },
  {
    path: 'model-specs',
    element: (
      <RequirePermission perm="platform.catalog.manage">
        <ModelSpecsPage />
      </RequirePermission>
    )
  },
  {
    path: 'instances',
    element: (
      <RequirePermission perm="tenant.manage">
        <InstancesRuntimePage />
      </RequirePermission>
    )
  },
  {
    path: 'sandboxes',
    element: (
      <RequirePermission perm="tenant.manage">
        <PlatformSandboxesPage />
      </RequirePermission>
    )
  },
  {
    path: 'usage',
    element: (
      <RequirePermission perm="tenant.manage">
        <PlatformUsagePage />
      </RequirePermission>
    )
  },
  {
    path: 'audit',
    element: (
      <RequirePermission perm="platform.audit.view">
        <IdentityAuditPage scope="platform" />
      </RequirePermission>
    )
  },
  {
    path: 'login-hosts',
    element: (
      <RequirePermission perm="tenant.manage">
        <LoginHostsPage />
      </RequirePermission>
    )
  },
  {
    path: 'branding',
    element: (
      <RequirePermission perm="tenant.manage">
        <BrandingPage />
      </RequirePermission>
    )
  },
  {
    path: 'feishu-app',
    element: <Navigate to="../login-hosts" replace />
  }
];

export const tenantPageRoutes: RouteObject[] = [
  {
    path: 'capability-policies',
    element: (
      <RequirePermission perm="capability.policy.manage">
        <CapabilityPolicyPage />
      </RequirePermission>
    )
  },
  { index: true, element: <OverviewPage /> },
  { path: 'users', element: <UserManagementPage /> },
  { path: 'login-events', element: <LoginEventsPage /> },
  { path: 'teams', element: <TenantTeamsPage /> },
  // Roles live on the user management page; deep links to /roles land there.
  { path: 'roles', element: <QueryPreservingNavigate to="../users" /> },
  // Legacy /sso deep links land on 企业集成 (channel binding + org sync).
  { path: 'sso', element: <QueryPreservingNavigate to="../enterprise-integration" /> },
  { path: 'enterprise-integration', element: <EnterpriseIntegrationPage /> },
  {
    path: 'speech-recognition',
    element: (
      <RequirePermission perm="model.manage">
        <SpeechRecognitionPage />
      </RequirePermission>
    )
  },
  // The old tenant Settings page was dissolved; its sections became
  // dedicated routes. Keep the redirect for stale links.
  { path: 'settings', element: <TenantSettingsRedirect /> },
  { path: 'endpoints', element: <EndpointsPage /> },
  {
    path: 'models/new',
    handle: { adminPageTitle: '新增模型' },
    element: <ModelCatalogCreatePage />
  },
  {
    path: 'models',
    handle: {
      adminPageTitle: (params: URLSearchParams) =>
        params.get('id')
          ? '模型详情'
          : params.get('create') === 'provider-model'
            ? '新增模型'
            : undefined
    },
    element: <ModelsPage />
  },
  { path: 'tags', element: <TagsPage /> },
  {
    path: 'agent/studio',
    handle: { adminPageTitle: '智能体编辑' },
    element: <AgentWorkbenchPage />
  },
  {
    path: 'agent/git-studio',
    handle: { adminPageTitle: 'Git 导入' },
    element: <AgentImportStudioPage kind="git" />
  },
  {
    path: 'agent/source-studio',
    handle: { adminPageTitle: '源码导入' },
    element: <AgentImportStudioPage kind="source" />
  },
  {
    path: 'agent/sorcestudio',
    element: <QueryPreservingNavigate to="/tenant/agent/source-studio" />
  },
  { path: 'workflow', handle: { adminPageTitle: '工作流编辑' }, element: <AgentWorkbenchPage /> },
  { path: 'workflows', element: <WorkflowListPage /> },
  {
    path: 'session-monitor',
    handle: {
      adminPageTitle: (params: URLSearchParams) =>
        params.get('session') ? '会话执行过程' : undefined
    },
    element: <SessionMonitorPage />
  },
  {
    path: 'agent/observability',
    handle: {
      adminPageTitle: (params: URLSearchParams) =>
        params.get('receipt')
          ? '核验记录'
          : params.get('execution') || params.get('run')
            ? '运行详情'
            : undefined
    },
    element: <AgentObservabilityPage />
  },
  { path: 'agent', element: <AgentCenterPage /> },
  {
    path: 'plugins',
    handle: {
      adminPageTitle: (params: URLSearchParams) => (params.get('plugin') ? '插件详情' : undefined)
    },
    element: <PluginsPage />
  },
  {
    path: 'skills',
    handle: {
      adminPageTitle: (params: URLSearchParams) => (params.get('skill') ? '技能详情' : undefined)
    },
    element: <SkillsPage />
  },
  {
    path: 'usage',
    handle: {
      adminPageTitle: (params: URLSearchParams) =>
        params.get('detail') === 'tokens'
          ? 'Token 用量'
          : params.get('detail') === 'missing'
            ? '统计缺口'
            : undefined
    },
    element: (
      <RequirePermission perm="usage.viewAll">
        <UsagePage />
      </RequirePermission>
    )
  },
  {
    path: 'exchange-rates',
    element: (
      <RequirePermission perm="usage.viewAll">
        <ExchangeRatesPage />
      </RequirePermission>
    )
  },
  { path: 'traces', element: <GatewayRequestTracesPage /> },
  { path: 'traces/span', handle: { adminPageTitle: '步骤详情' }, element: <SpanDetailPage /> },
  { path: 'traces/detail', handle: { adminPageTitle: '请求详情' }, element: <TraceDetailPage /> },
  { path: 'gateway-requests', element: <GatewayRequestsRedirect /> },
  {
    path: 'model-services',
    element: (
      <RequirePermission perm="api.manage" fallback={<QueryPreservingNavigate to=".." />}>
        <ModelServicesPage />
      </RequirePermission>
    )
  },
  {
    path: 'gateway-security',
    element: (
      <RequirePermission perm="api.manage" fallback={<QueryPreservingNavigate to=".." />}>
        <GatewaySecurityPolicyPage />
      </RequirePermission>
    )
  },
  {
    path: 'quotas',
    element: (
      <RequirePermission perm="quota.manage">
        <QuotasPage />
      </RequirePermission>
    )
  },
  {
    path: 'interaction-ops',
    element: (
      <RequireAnyPermission perms={['sandbox.read']}>
        <InteractionOpsPage />
      </RequireAnyPermission>
    )
  },
  {
    path: 'computer-use-guide',
    element: (
      <RequireAnyPermission perms={['sandbox.read']}>
        <ComputerUseGuidePage />
      </RequireAnyPermission>
    )
  },
  { path: 'interaction-endpoints', element: <InteractionEndpointsPage /> },
  { path: 'interaction-devices', element: <InteractionDevicesPage /> },
  { path: 'node-pairing', element: <NodePairingGuidePage /> },
  {
    path: 'starmap',
    handle: { adminPageTitle: '织星' },
    element: (
      <RequirePermission perm="agent.manage">
        <EnterpriseStarmapPage />
      </RequirePermission>
    )
  },
  {
    path: 'audit',
    element: (
      <RequirePermission perm="audit.view">
        <EnterpriseAuditPage />
      </RequirePermission>
    )
  }
];

/** Distinct route objects so two prefixes can share one page table in one router. */
export function copyAdminRoutes(routes: RouteObject[]): RouteObject[] {
  return routes.map((route) =>
    route.children ? { ...route, children: copyAdminRoutes(route.children) } : { ...route }
  );
}

/** Permission-gated management routes mounted directly by the unified app router. */
export const adminRouteChildren: RouteObject[] = [
  { path: '/forbidden', element: <ForbiddenPage /> },
  {
    path: '/platform',
    element: (
      <RequireAnyPermission
        perms={['tenant.manage', 'platform.catalog.manage', 'platform.audit.view']}
      >
        <CenterLayout />
      </RequireAnyPermission>
    ),
    children: copyAdminRoutes(centerPageRoutes)
  },
  {
    path: '/center',
    element: (
      // The center shell admits any center operator (workspace manager OR
      // platform auditor); each page applies its own stricter guard below.
      <RequireAnyPermission
        perms={['tenant.manage', 'platform.catalog.manage', 'platform.audit.view']}
      >
        <CenterLayout />
      </RequireAnyPermission>
    ),
    children: copyAdminRoutes(centerPageRoutes)
  },
  {
    path: '/console',
    element: (
      <RequirePermission perm="workspace.access">
        <TenantLayout />
      </RequirePermission>
    ),
    children: copyAdminRoutes(tenantPageRoutes)
  },
  {
    path: '/tenant',
    element: (
      <RequirePermission perm="workspace.access">
        <TenantLayout />
      </RequirePermission>
    ),
    children: copyAdminRoutes(tenantPageRoutes)
  }
];

function QueryPreservingNavigate({
  to,
  query
}: {
  to: string;
  query?: Record<string, string | undefined>;
}) {
  const location = useLocation();
  return <Navigate to={withRouteQuery(`${to}${location.search}`, query)} replace />;
}

/** Route the dissolved tenant Settings sections to their new pages. */
function TenantSettingsRedirect() {
  const { tid, section } = useAdminRouteQuery();
  const target = legacyTenantSettingsTarget(section);
  if (target.startsWith('/settings')) {
    return <ExternalRedirect to={target} />;
  }
  return <Navigate to={withRouteQuery(target, { tid })} replace />;
}
