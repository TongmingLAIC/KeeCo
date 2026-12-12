import {
  Activity,
  AppWindow,
  ArrowLeftRight,
  AudioLines,
  Bot,
  Boxes,
  Building2,
  Cable,
  ChartColumn,
  Container,
  FileSearch,
  Globe2,
  LayoutDashboard,
  LockKeyhole,
  LogIn,
  MessagesSquare,
  MonitorCog,
  MonitorSmartphone,
  MousePointerClick,
  Palette,
  Puzzle,
  QrCode,
  Radar,
  Route,
  ScrollText,
  Settings,
  Server,
  ShieldCheck,
  Sparkles,
  Tags,
  UserRoundCog,
  UsersRound,
  WalletCards,
  Workflow
} from 'lucide-react';
import type { ComponentType } from 'react';
import type { Permission } from '@keeco/shared/auth';
import { canonicalAdminPathname, tenantRoute } from './routing';

export type AdminNavigationView = 'center' | 'tenant';

export type AdminNavigationGroupKey =
  | 'workbench'
  | 'ai-resources'
  | 'agent-apps'
  | 'organization'
  | 'devices'
  | 'operations'
  | 'cost-governance'
  | 'security-audit'
  | 'platform-settings'
  | 'tenant-settings';

export interface AdminNavigationGroup {
  key: AdminNavigationGroupKey;
  i18nKey: string;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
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
}

/** Menu order: top-level entries first, then each group. A group with one visible entry shows it flat. */
export const adminNavigationGroups: AdminNavigationGroup[] = [
  { key: 'workbench', i18nKey: 'nav.groups.workbench', label: '首页', icon: LayoutDashboard },
  { key: 'ai-resources', i18nKey: 'nav.groups.aiResources', label: '模型与供应商', icon: Boxes },
  { key: 'agent-apps', i18nKey: 'nav.groups.agentApps', label: '智能体与应用', icon: Bot },
  { key: 'organization', i18nKey: 'nav.groups.organization', label: '组织与访问', icon: Building2 },
  { key: 'devices', i18nKey: 'nav.groups.devices', label: '设备与终端', icon: MonitorCog },
  { key: 'operations', i18nKey: 'nav.groups.operations', label: '运行与运维', icon: Activity },
  {
    key: 'cost-governance',
    i18nKey: 'nav.groups.costGovernance',
    label: '用量与成本',
    icon: WalletCards
  },
  {
    key: 'security-audit',
    i18nKey: 'nav.groups.securityAudit',
    label: '安全与审计',
    icon: ShieldCheck
  },
  {
    key: 'platform-settings',
    i18nKey: 'nav.groups.platformSettings',
    label: '平台设置',
    icon: Settings
  },
  {
    key: 'tenant-settings',
    i18nKey: 'nav.groups.tenantSettings',
    label: '企业设置',
    icon: Settings
  }
];

export function buildCenterNavigation(): AdminNavigationItemDefinition[] {
  return [
    {
      key: 'overview',
      view: 'center',
      group: 'workbench',
      icon: LayoutDashboard,
      i18nKey: 'nav.center.overview',
      fallbackLabel: '首页',
      to: '/center',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'tenants',
      view: 'center',
      group: 'workbench',
      icon: Building2,
      i18nKey: 'nav.center.tenants',
      fallbackLabel: '企业',
      to: '/center/workspaces',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'model-specs',
      view: 'center',
      group: 'ai-resources',
      icon: Boxes,
      i18nKey: 'nav.center.modelSpecs',
      fallbackLabel: '模型规格',
      to: '/center/model-specs',
      requiredAnyPermissions: ['platform.catalog.manage']
    },
    {
      key: 'instances',
      view: 'center',
      group: 'operations',
      icon: Server,
      i18nKey: 'nav.center.instances',
      fallbackLabel: '服务实例',
      to: '/center/instances',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'sandboxes',
      view: 'center',
      group: 'operations',
      icon: Container,
      i18nKey: 'nav.center.sandboxes',
      fallbackLabel: '隔离环境',
      to: '/center/sandboxes',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'usage',
      view: 'center',
      group: 'cost-governance',
      icon: ChartColumn,
      i18nKey: 'nav.center.usage',
      fallbackLabel: '用量分析',
      to: '/center/usage',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'audit',
      view: 'center',
      group: 'security-audit',
      icon: ScrollText,
      i18nKey: 'nav.center.audit',
      fallbackLabel: '审计日志',
      to: '/center/audit',
      requiredAnyPermissions: ['platform.audit.view']
    },
    {
      key: 'login-hosts',
      view: 'center',
      group: 'platform-settings',
      icon: Globe2,
      i18nKey: 'nav.center.loginHosts',
      fallbackLabel: '域名与登录',
      to: '/center/login-hosts',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'branding',
      view: 'center',
      group: 'platform-settings',
      icon: Palette,
      i18nKey: 'nav.center.branding',
      fallbackLabel: '网站外观',
      to: '/center/branding',
      requiredAnyPermissions: ['tenant.manage']
    }
  ];
}

export function buildTenantNavigation(tenantId: string): AdminNavigationItemDefinition[] {
  const path = (suffix = '', values?: Record<string, string>) =>
    tenantRoute(tenantId, suffix, values);

  return [
    {
      key: 'overview',
      view: 'tenant',
      group: 'workbench',
      icon: LayoutDashboard,
      i18nKey: 'nav.tenant.overview',
      fallbackLabel: '首页',
      to: path()
    },
    {
      key: 'endpoints',
      view: 'tenant',
      group: 'ai-resources',
      icon: Server,
      i18nKey: 'nav.tenant.endpoints',
      fallbackLabel: '供应商',
      to: path('endpoints')
    },
    {
      key: 'models',
      view: 'tenant',
      group: 'ai-resources',
      icon: Boxes,
      i18nKey: 'nav.tenant.models',
      fallbackLabel: '模型',
      to: path('models')
    },
    {
      key: 'model-services',
      view: 'tenant',
      group: 'ai-resources',
      icon: Boxes,
      i18nKey: 'nav.tenant.modelServices',
      fallbackLabel: '模型服务',
      to: path('model-services'),
      requiredAnyPermissions: ['api.manage']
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
      key: 'gateway-security',
      view: 'tenant',
      group: 'ai-resources',
      icon: ShieldCheck,
      i18nKey: 'nav.tenant.gatewaySecurity',
      fallbackLabel: '网关安全',
      to: path('gateway-security'),
      requiredAnyPermissions: ['api.manage']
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
      key: 'agent-center',
      view: 'tenant',
      group: 'agent-apps',
      icon: Bot,
      i18nKey: 'nav.tenant.agentCenter',
      fallbackLabel: '智能体',
      to: path('agent')
    },
    {
      key: 'workflows',
      view: 'tenant',
      group: 'agent-apps',
      icon: Workflow,
      i18nKey: 'nav.tenant.workflows',
      fallbackLabel: '工作流',
      to: path('workflows')
    },
    {
      key: 'agent-runtime-observability',
      view: 'tenant',
      group: 'agent-apps',
      icon: Radar,
      i18nKey: 'nav.tenant.agentRuntimeObservability',
      fallbackLabel: '运行监控',
      to: path('agent/observability')
    },
    {
      key: 'session-monitor',
      view: 'tenant',
      group: 'agent-apps',
      icon: MessagesSquare,
      i18nKey: 'nav.tenant.sessionMonitor',
      fallbackLabel: '会话监控',
      to: path('session-monitor')
    },
    {
      key: 'plugins',
      view: 'tenant',
      group: 'agent-apps',
      icon: Puzzle,
      i18nKey: 'nav.tenant.plugins',
      fallbackLabel: '插件',
      to: path('plugins')
    },
    {
      key: 'skills',
      view: 'tenant',
      group: 'agent-apps',
      icon: Sparkles,
      i18nKey: 'nav.tenant.skills',
      fallbackLabel: '技能',
      to: path('skills')
    },
    {
      key: 'users',
      view: 'tenant',
      group: 'organization',
      icon: UserRoundCog,
      i18nKey: 'nav.tenant.users',
      fallbackLabel: '成员',
      to: path('users'),
      requiredAnyPermissions: ['user.create']
    },
    {
      key: 'teams',
      view: 'tenant',
      group: 'organization',
      icon: UsersRound,
      i18nKey: 'nav.tenant.teams',
      fallbackLabel: '团队',
      to: path('teams')
    },
    {
      key: 'login-events',
      view: 'tenant',
      group: 'organization',
      icon: LogIn,
      i18nKey: 'nav.tenant.loginEvents',
      fallbackLabel: '登录记录',
      to: path('login-events'),
      requiredAnyPermissions: ['user.create', 'audit.view']
    },
    {
      key: 'interaction-ops',
      view: 'tenant',
      group: 'devices',
      icon: MonitorCog,
      i18nKey: 'nav.tenant.interactionOps',
      fallbackLabel: '浏览器与桌面',
      to: path('interaction-ops'),
      requiredAnyPermissions: ['sandbox.read']
    },
    {
      // Members discover endpoints; registration and revocation are gated by the server (403 shown as is).
      key: 'interaction-endpoints',
      view: 'tenant',
      group: 'devices',
      icon: AppWindow,
      i18nKey: 'nav.tenant.interactionEndpoints',
      fallbackLabel: '浏览器端点',
      to: path('interaction-endpoints')
    },
    {
      key: 'interaction-devices',
      view: 'tenant',
      group: 'devices',
      icon: MonitorSmartphone,
      i18nKey: 'nav.tenant.interactionDevices',
      fallbackLabel: '共享设备',
      to: path('interaction-devices')
    },
    {
      // Account-level: the owner issues pairing codes, so there is no tenant administrator gate.
      key: 'node-pairing',
      view: 'tenant',
      group: 'devices',
      icon: QrCode,
      i18nKey: 'nav.tenant.nodePairing',
      fallbackLabel: '节点配对',
      to: path('node-pairing')
    },
    {
      key: 'computer-use-guide',
      view: 'tenant',
      group: 'devices',
      icon: MousePointerClick,
      i18nKey: 'nav.tenant.computerUseGuide',
      fallbackLabel: '电脑操作',
      to: path('computer-use-guide'),
      requiredAnyPermissions: ['sandbox.read']
    },
    {
      key: 'usage',
      view: 'tenant',
      group: 'cost-governance',
      icon: ChartColumn,
      i18nKey: 'nav.tenant.usage',
      fallbackLabel: '用量分析',
      requiredAnyPermissions: ['usage.viewAll'],
      to: path('usage')
    },
    {
      key: 'quotas',
      view: 'tenant',
      group: 'cost-governance',
      icon: WalletCards,
      i18nKey: 'nav.tenant.quotas',
      fallbackLabel: '预算与配额',
      requiredAnyPermissions: ['quota.manage'],
      to: path('quotas')
    },
    {
      key: 'exchange-rates',
      view: 'tenant',
      group: 'cost-governance',
      icon: ArrowLeftRight,
      i18nKey: 'nav.tenant.exchangeRates',
      fallbackLabel: '汇率',
      requiredAnyPermissions: ['usage.viewAll'],
      to: path('exchange-rates')
    },
    {
      key: 'capability-policies',
      view: 'tenant',
      group: 'security-audit',
      icon: LockKeyhole,
      i18nKey: 'nav.tenant.capabilityPolicies',
      fallbackLabel: '能力策略',
      to: path('capability-policies'),
      requiredAnyPermissions: ['capability.policy.manage']
    },
    {
      key: 'audit',
      view: 'tenant',
      group: 'security-audit',
      icon: FileSearch,
      i18nKey: 'nav.tenant.audit',
      fallbackLabel: '审计日志',
      to: path('audit'),
      requiredAnyPermissions: ['audit.view']
    },
    {
      // Channel binding, directory sync and login email domains; sign-in itself is configured on the platform.
      key: 'enterprise-integration',
      view: 'tenant',
      group: 'tenant-settings',
      icon: Cable,
      i18nKey: 'nav.tenant.enterpriseIntegration',
      fallbackLabel: '企业集成',
      to: path('enterprise-integration')
    },
    {
      key: 'tags',
      view: 'tenant',
      group: 'tenant-settings',
      icon: Tags,
      i18nKey: 'nav.tenant.tags',
      fallbackLabel: '标签',
      to: path('tags')
    }
  ];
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
