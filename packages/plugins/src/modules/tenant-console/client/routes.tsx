import { lazy } from 'react';
import { Navigate, useLocation, type RouteObject } from 'react-router-dom';
import { RequireAnyPermission } from '@keeco/components/advanced/auth/RequireAnyPermission';
import { RequirePermission } from '@keeco/components/advanced/auth/RequirePermission';
import { ExternalRedirect } from '@keeco/components/advanced/auth/ExternalRedirect';
import { legacyTenantSettingsTarget } from './applications';
import { useAdminRouteQuery, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';

export function createTenantConsoleRoutes() {
  const TenantLayout = lazy(() => import('./shells/TenantLayout'));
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
  const EnterpriseAccessSettings = lazy(() => import('./pages/tenant/EnterpriseAccessSettings'));
  const EnterpriseAuditPage = lazy(() => import('./pages/tenant/EnterpriseAuditPage'));
  const ExchangeRatesPage = lazy(() => import('./pages/tenant/ExchangeRatesPage'));
  const UsagePage = lazy(() => import('./pages/tenant/UsagePage'));
  const QuotasPage = lazy(() => import('./pages/tenant/QuotasPage'));
  const GatewayRequestTracesPage = lazy(() => import('./pages/tenant/GatewayRequestTracesPage'));
  const TraceDetailPage = lazy(() => import('./pages/tenant/TraceDetailPage'));
  const SpanDetailPage = lazy(() => import('./pages/tenant/SpanDetailPage'));
  const GatewayRequestsRedirect = lazy(() => import('./pages/tenant/GatewayRequestsRedirect'));
  const ServiceAccountsPage = lazy(() => import('./pages/tenant/ServiceAccountsPage'));
  const GatewaySecurityPolicyPage = lazy(() => import('./pages/tenant/GatewaySecurityPolicyPage'));
  const ModelServicesPage = lazy(() => import('./pages/tenant/ModelServicesPage'));
  const EnterpriseIntegrationPage = lazy(() => import('./pages/tenant/EnterpriseIntegrationPage'));
  const InteractionOpsPage = lazy(() => import('./pages/tenant/InteractionOpsPage'));
  const ComputerUseGuidePage = lazy(() => import('./pages/tenant/ComputerUseGuidePage'));
  const EnterpriseStarmapPage = lazy(() => import('./pages/tenant/EnterpriseStarmapPage'));
  const InteractionEndpointsPage = lazy(() => import('./pages/tenant/InteractionEndpointsPage'));
  const InteractionDevicesPage = lazy(() => import('./pages/tenant/InteractionDevicesPage'));
  const NodePairingGuidePage = lazy(() => import('./pages/tenant/NodePairingGuidePage'));
  const SpeechRecognitionPage = lazy(() => import('./pages/tenant/SpeechRecognitionPage'));

  const pages: RouteObject[] = [
    { path: 'capability-policies', element: <QueryPreservingNavigate to="../resource-grants" /> },
    {
      path: 'resource-grants',
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          params.get('resource') ? '管理授权' : undefined
      },
      element: (
        <RequireAnyPermission perms={['capability.policy.manage', 'model.grant']}>
          <EnterpriseAccessSettings />
        </RequireAnyPermission>
      )
    },
    { index: true, element: <OverviewPage /> },
    {
      path: 'users',
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          params.get('users_member') ? '成员详情' : undefined
      },
      element: <UserManagementPage />
    },
    { path: 'login-events', element: <LoginEventsPage /> },
    {
      path: 'teams',
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          params.get('teamView') === 'manage' && params.get('team') ? '团队管理' : undefined
      },
      element: <TenantTeamsPage />
    },
    { path: 'roles', element: <QueryPreservingNavigate to="../users" /> },
    { path: 'sso', element: <QueryPreservingNavigate to="../enterprise-integration" /> },
    {
      path: 'enterprise-integration',
      handle: {
        adminPageTitle: (params: URLSearchParams) => {
          if (params.get('view') === 'domains') return '允许登录邮箱域';
          if (params.get('view') === 'domain-error') return '邮箱域规则读取失败';
          if (params.get('provider'))
            return params.get('provider') === 'feishu' ? '飞书企业绑定' : '企业绑定';
          return undefined;
        }
      },
      element: <EnterpriseIntegrationPage />
    },
    {
      path: 'speech-recognition',
      element: (
        <RequirePermission perm="model.manage">
          <SpeechRecognitionPage />
        </RequirePermission>
      )
    },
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
    {
      path: 'tags',
      handle: {
        adminPageTitle: (params: URLSearchParams) => {
          const id = params.get('editId');
          return id === 'new' ? '新增标签' : id ? '标签详情' : undefined;
        }
      },
      element: <TagsPage />
    },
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
    {
      path: 'workflow',
      handle: { adminPageTitle: '工作流编辑' },
      element: <AgentWorkbenchPage />
    },
    { path: 'workflows', element: <WorkflowListPage /> },
    {
      path: 'session-monitor',
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          params.get('session') ? '会话执行过程' : undefined
      },
      element: (
        <RequirePermission perm="agent.manage">
          <SessionMonitorPage />
        </RequirePermission>
      )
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
      element: (
        <RequirePermission perm="agent.manage">
          <AgentObservabilityPage />
        </RequirePermission>
      )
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
        adminPageTitle: (params: URLSearchParams) =>
          !params.get('skill')
            ? undefined
            : params.get('edit') === 'content'
              ? '编辑技能正文'
              : '技能详情'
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
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          Number(params.get('page')) > 1 ? '汇率历史' : undefined
      },
      element: (
        <RequirePermission perm="usage.viewAll">
          <ExchangeRatesPage />
        </RequirePermission>
      )
    },
    {
      path: 'traces',
      element: (
        <RequirePermission perm="usage.viewAll">
          <GatewayRequestTracesPage />
        </RequirePermission>
      )
    },
    {
      path: 'traces/span',
      handle: { adminPageTitle: '步骤详情' },
      element: (
        <RequirePermission perm="usage.viewAll">
          <SpanDetailPage />
        </RequirePermission>
      )
    },
    {
      path: 'traces/detail',
      handle: { adminPageTitle: '请求详情' },
      element: (
        <RequirePermission perm="usage.viewAll">
          <TraceDetailPage />
        </RequirePermission>
      )
    },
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
      path: 'service-accounts',
      element: (
        <RequirePermission perm="api.manage" fallback={<QueryPreservingNavigate to=".." />}>
          <ServiceAccountsPage />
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
      handle: {
        adminPageTitle: (params: URLSearchParams) =>
          params.get('view') === 'edit'
            ? '编辑企业预算'
            : params.get('risk')
              ? '额度预警'
              : undefined
      },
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
  return {
    paths: ['/console', '/tenant'],
    element: (
      <RequirePermission perm="workspace.access">
        <TenantLayout />
      </RequirePermission>
    ),
    pages
  };
}

function QueryPreservingNavigate({ to }: { to: string }) {
  const location = useLocation();
  return <Navigate to={withRouteQuery(to + location.search)} replace />;
}

function TenantSettingsRedirect() {
  const { tid, section } = useAdminRouteQuery();
  const target = legacyTenantSettingsTarget(section);
  if (target.startsWith('/settings')) {
    return <ExternalRedirect to={target} />;
  }
  return <Navigate to={withRouteQuery(target, { tid })} replace />;
}
