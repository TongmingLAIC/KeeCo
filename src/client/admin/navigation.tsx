import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import {
  Activity,
  AudioLines,
  Bot,
  Brush,
  Boxes,
  Building2,
  Gauge,
  FileSearch,
  KeyRound,
  RefreshCcw,
  GitBranch,
  Globe2,
  LogIn,
  Network,
  PlugZap,
  Route,
  ShieldCheck,
  Tags,
  UserRoundCog,
  WalletCards
} from 'lucide-react';
import type { ComponentType } from 'react';
import type { Permission } from '@keeco/shared/auth';
import { canonicalAdminPathname, tenantRoute } from './routing';
import { restoredManagementCapabilities } from '../shared/menu/restoredCapabilities';

function restoredNavigation(
  view: AdminNavigationView,
  tenantId = ''
): AdminNavigationItemDefinition[] {
  return restoredManagementCapabilities
    .filter((item) => item.scope === (view === 'center' ? 'platform' : 'tenant'))
    .map((item) => ({
      key: item.key,
      view,
      group: item.group,
      icon:
        item.group === 'operations'
          ? Activity
          : item.group === 'cost-governance'
            ? WalletCards
            : Gauge,
      i18nKey: `nav.${view}.${item.key}`,
      fallbackLabel: item.name,
      to:
        view === 'center'
          ? item.path
            ? `/center/${item.path}`
            : '/center'
          : tenantRoute(tenantId, item.path),
      requiredAnyPermissions: item.permissions,
      enterpriseWorkspace: item.enterpriseWorkspace
    }));
}

export type AdminNavigationView = 'center' | 'tenant';

export type AdminNavigationGroupKey =
  | 'workbench'
  | 'ai-resources'
  | 'public-infrastructure'
  | 'agent-apps'
  | 'organization'
  | 'operations'
  | 'cost-governance'
  | 'security-audit'
  | 'platform-settings';

export interface AdminNavigationGroup {
  key: AdminNavigationGroupKey;
  i18nKey: string;
  label: string;
}

export interface AdminNavigationItemDefinition {
  key: string;
  view: AdminNavigationView;
  group: AdminNavigationGroupKey;
  icon: ComponentType<{ size?: number; className?: string }>;
  i18nKey: string;
  fallbackLabel: string;
  to: string;
  requiredAnyPermissions?: Permission[];
  /**
   * Enterprise workspace administration (members, enterprise policy, cross-owner
   * monitoring). A local-only owner has no enterprise tenant, so these entries
   * never apply to the personal-local client.
   */
  enterpriseWorkspace?: boolean;
}

export const adminNavigationGroups: AdminNavigationGroup[] = [
  { key: 'workbench', i18nKey: 'nav.groups.workbench', label: '运营工作台' },
  { key: 'ai-resources', i18nKey: 'nav.groups.aiResources', label: 'AI 资源供给' },
  {
    key: 'public-infrastructure',
    i18nKey: 'nav.groups.publicInfrastructure',
    label: '公共基础设施'
  },
  { key: 'agent-apps', i18nKey: 'nav.groups.agentApps', label: '智能体和应用' },
  { key: 'organization', i18nKey: 'nav.groups.organization', label: '组织与访问' },
  { key: 'operations', i18nKey: 'nav.groups.operations', label: '运行与运维' },
  { key: 'cost-governance', i18nKey: 'nav.groups.costGovernance', label: '成本与治理' },
  { key: 'security-audit', i18nKey: 'nav.groups.securityAudit', label: '安全与审计' },
  { key: 'platform-settings', i18nKey: 'nav.groups.platformSettings', label: '平台设置' }
];

export function buildCenterNavigation(): AdminNavigationItemDefinition[] {
  return [
    ...restoredNavigation('center'),
    {
      key: 'tenants',
      view: 'center',
      group: 'workbench',
      icon: Building2,
      i18nKey: 'nav.center.tenants',
      fallbackLabel: '租户 / 工作区',
      to: '/center/workspaces',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'model-specs',
      view: 'center',
      group: 'ai-resources',
      icon: Boxes,
      i18nKey: 'nav.center.modelSpecs',
      fallbackLabel: '标准模型资产',
      to: '/center/model-specs',
      requiredAnyPermissions: ['platform.catalog.manage']
    },
    {
      key: 'audit',
      view: 'center',
      group: 'security-audit',
      icon: ShieldCheck,
      i18nKey: 'nav.center.audit',
      fallbackLabel: '平台审计',
      to: '/center/audit',
      requiredAnyPermissions: ['platform.audit.view']
    },
    {
      key: 'login-hosts',
      view: 'center',
      group: 'platform-settings',
      icon: Globe2,
      i18nKey: 'nav.center.loginHosts',
      fallbackLabel: '域名与准入',
      to: '/center/login-hosts',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'branding',
      view: 'center',
      group: 'platform-settings',
      icon: Brush,
      i18nKey: 'nav.center.branding',
      fallbackLabel: '网站外观设置',
      to: '/center/branding',
      requiredAnyPermissions: ['tenant.manage']
    }
  ];
}

export function buildTenantNavigation(tenantId: string): AdminNavigationItemDefinition[] {
  const path = (suffix = '', values?: Record<string, string>) =>
    tenantRoute(tenantId, suffix, values);

  return [
    ...restoredNavigation('tenant', tenantId),
    {
      // WP12 步骤 5：交互资源运维面（权限归属/健康/容量/错误）。
      key: 'interaction-ops',
      view: 'tenant',
      group: 'operations',
      icon: Globe2,
      i18nKey: 'nav.tenant.interactionOps',
      fallbackLabel: '浏览器与桌面',
      to: path('interaction-ops'),
      requiredAnyPermissions: ['sandbox.read']
    },
    {
      // Computer Use 权限引导（2026-10-17 slice ①）：驱动 pin + macOS TCC
      // 活探测 + 分步授权指引；与运维面同门（sandbox.read）。
      key: 'computer-use-guide',
      view: 'tenant',
      group: 'operations',
      icon: Globe2,
      i18nKey: 'nav.tenant.computerUseGuide',
      fallbackLabel: '电脑操作权限',
      to: path('computer-use-guide'),
      requiredAnyPermissions: ['sandbox.read']
    },
    {
      key: 'overview',
      view: 'tenant',
      group: 'workbench',
      icon: Gauge,
      i18nKey: 'nav.tenant.overview',
      fallbackLabel: '总览驾驶舱',
      to: path()
    },
    {
      key: 'endpoints',
      view: 'tenant',
      group: 'ai-resources',
      icon: Network,
      i18nKey: 'nav.tenant.endpoints',
      fallbackLabel: 'API 网关路由',
      to: path('endpoints')
    },
    {
      key: 'models',
      view: 'tenant',
      group: 'ai-resources',
      icon: Boxes,
      i18nKey: 'nav.tenant.models',
      fallbackLabel: '模型目录',
      to: path('models')
    },
    {
      key: 'tags',
      view: 'tenant',
      group: 'public-infrastructure',
      icon: Tags,
      i18nKey: 'nav.tenant.tags',
      fallbackLabel: '全局标签',
      to: path('tags')
    },
    {
      key: 'agent-center',
      view: 'tenant',
      group: 'agent-apps',
      icon: Bot,
      i18nKey: 'nav.tenant.agentCenter',
      fallbackLabel: '智能体管理',
      to: path('agent')
    },
    {
      key: 'workflows',
      view: 'tenant',
      group: 'agent-apps',
      icon: GitBranch,
      i18nKey: 'nav.tenant.workflows',
      fallbackLabel: '工作流管理',
      to: path('workflows')
    },
    {
      key: 'session-monitor',
      view: 'tenant',
      group: 'agent-apps',
      icon: Activity,
      i18nKey: 'nav.tenant.sessionMonitor',
      fallbackLabel: '会话监控',
      to: path('session-monitor'),
      enterpriseWorkspace: true
    },
    {
      key: 'agent-runtime-observability',
      view: 'tenant',
      group: 'agent-apps',
      icon: Activity,
      i18nKey: 'nav.tenant.agentRuntimeObservability',
      fallbackLabel: '运行监控',
      to: path('agent/observability'),
      enterpriseWorkspace: true
    },
    {
      key: 'plugins',
      view: 'tenant',
      group: 'agent-apps',
      icon: spectrumIcons.plugin,
      i18nKey: 'nav.tenant.plugins',
      fallbackLabel: '插件治理',
      to: path('plugins'),
      enterpriseWorkspace: true
    },
    {
      key: 'skills',
      view: 'tenant',
      group: 'agent-apps',
      icon: spectrumIcons.skill,
      i18nKey: 'nav.tenant.skills',
      fallbackLabel: '技能管理',
      to: path('skills')
    },
    {
      key: 'websearch',
      view: 'tenant',
      group: 'agent-apps',
      icon: Globe2,
      i18nKey: 'nav.tenant.websearch',
      fallbackLabel: 'WebSearch 策略',
      to: path('websearch'),
      enterpriseWorkspace: true
    },
    {
      key: 'users',
      view: 'tenant',
      group: 'organization',
      icon: UserRoundCog,
      i18nKey: 'nav.tenant.users',
      fallbackLabel: '用户管理',
      to: path('users'),
      requiredAnyPermissions: ['user.create'],
      enterpriseWorkspace: true
    },
    {
      key: 'login-events',
      view: 'tenant',
      group: 'organization',
      icon: LogIn,
      i18nKey: 'nav.tenant.loginEvents',
      fallbackLabel: '登录记录',
      to: path('login-events'),
      requiredAnyPermissions: ['user.create', 'audit.view'],
      enterpriseWorkspace: true
    },
    {
      key: 'default-password',
      view: 'tenant',
      group: 'organization',
      icon: KeyRound,
      i18nKey: 'nav.tenant.defaultPassword',
      fallbackLabel: '默认初始密码',
      to: path('default-password'),
      requiredAnyPermissions: ['user.create'],
      enterpriseWorkspace: true
    },
    {
      key: 'teams',
      view: 'tenant',
      group: 'organization',
      icon: Building2,
      i18nKey: 'nav.tenant.teams',
      fallbackLabel: '团队与成员',
      to: path('teams')
    },
    {
      key: 'enterprise-integration',
      view: 'tenant',
      group: 'organization',
      icon: PlugZap,
      i18nKey: 'nav.tenant.enterpriseIntegration',
      fallbackLabel: '企业集成',
      // Channel binding + org directory sync + login email domains.
      // Real SSO/OAuth login config is platform-side (login hosts).
      to: path('enterprise-integration'),
      enterpriseWorkspace: true
    },
    {
      // 企业浏览器 attach 端点（WP12 步骤 1，A23 企业 overlay）：成员发现，
      // 写操作由服务端 tenant_admin 门（403 如实呈现）。
      key: 'interaction-endpoints',
      view: 'tenant',
      group: 'organization',
      icon: PlugZap,
      i18nKey: 'nav.tenant.interactionEndpoints',
      fallbackLabel: '企业浏览器端点',
      to: path('interaction-endpoints'),
      enterpriseWorkspace: true
    },
    {
      // 企业共享设备（A23 设备 overlay）：公司节点对全体 LIVE 成员可用。
      key: 'interaction-devices',
      view: 'tenant',
      group: 'organization',
      icon: PlugZap,
      i18nKey: 'nav.tenant.interactionDevices',
      fallbackLabel: '企业共享设备',
      to: path('interaction-devices'),
      enterpriseWorkspace: true
    },
    {
      // 节点配对引导（slice ③，WP10 §14）：属主签发一次性配对码 + 节点
      // 台账/凭据撤销。账号级操作（无租户管理员门）。
      key: 'node-pairing',
      view: 'tenant',
      group: 'organization',
      icon: PlugZap,
      i18nKey: 'nav.tenant.nodePairing',
      fallbackLabel: '节点配对',
      to: path('node-pairing')
    },
    {
      key: 'gateway-security',
      view: 'tenant',
      group: 'ai-resources',
      icon: ShieldCheck,
      i18nKey: 'nav.tenant.gatewaySecurity',
      fallbackLabel: '网关安全策略',
      to: path('gateway-security')
    },
    {
      key: 'traces',
      view: 'tenant',
      group: 'ai-resources',
      icon: Route,
      i18nKey: 'nav.tenant.traces',
      fallbackLabel: '模型请求',
      to: path('traces')
    },
    {
      key: 'speech-recognition',
      view: 'tenant',
      group: 'ai-resources',
      icon: AudioLines,
      i18nKey: 'nav.tenant.speechRecognition',
      fallbackLabel: '语音识别',
      to: path('speech-recognition'),
      requiredAnyPermissions: ['model.manage']
    },
    {
      key: 'usage',
      view: 'tenant',
      group: 'cost-governance',
      icon: WalletCards,
      i18nKey: 'nav.tenant.usage',
      fallbackLabel: '用量分析',
      requiredAnyPermissions: ['usage.viewAll'],
      to: path('usage')
    },
    {
      key: 'exchange-rates',
      view: 'tenant',
      group: 'cost-governance',
      icon: RefreshCcw,
      i18nKey: 'nav.tenant.exchangeRates',
      fallbackLabel: '汇率管理',
      requiredAnyPermissions: ['usage.viewAll'],
      to: path('exchange-rates'),
      enterpriseWorkspace: true
    },
    {
      key: 'capability-policies',
      view: 'tenant',
      group: 'security-audit',
      icon: ShieldCheck,
      i18nKey: 'nav.tenant.capabilityPolicies',
      fallbackLabel: '智能体授权策略',
      to: path('capability-policies'),
      requiredAnyPermissions: ['capability.policy.manage'],
      enterpriseWorkspace: true
    },
    {
      key: 'audit',
      view: 'tenant',
      group: 'security-audit',
      icon: FileSearch,
      i18nKey: 'nav.tenant.audit',
      fallbackLabel: '操作审计',
      to: path('audit'),
      requiredAnyPermissions: ['audit.view']
    }
  ];
}

/** Local-only owners have no enterprise tenant: enterprise workspace entries never apply. */
export function filterTenantNavigationForOwner(
  items: AdminNavigationItemDefinition[],
  localOwner: boolean
): AdminNavigationItemDefinition[] {
  return localOwner ? items.filter((item) => !item.enterpriseWorkspace) : items;
}

export function resolveAdminActiveKey(
  pathname: string,
  items: AdminNavigationItemDefinition[],
  fallbackKey: string
): string {
  pathname = canonicalAdminPathname(pathname);
  if (pathname.includes('/teams/')) return 'teams';

  // Keep the workflow list and editor under one active navigation item.
  if (/\/workflows(\/|$)/.test(pathname) || /\/workflow(\/|$)/.test(pathname)) {
    return 'workflows';
  }
  if (/\/agent\/observability(\/|$)/.test(pathname)) {
    return 'agent-runtime-observability';
  }
  if (/\/agent(\/|$)/.test(pathname)) {
    return 'agent-center';
  }

  const match = items
    .filter((item) => {
      const itemPath = item.to.split('?')[0];
      return pathname === itemPath || pathname.startsWith(`${itemPath}/`);
    })
    .sort((left, right) => right.to.length - left.to.length)[0];

  return match?.key ?? fallbackKey;
}
