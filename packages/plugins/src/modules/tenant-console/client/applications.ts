import type { Permission } from '@keeco/shared/auth';
import type { ApplicationPage, ConsoleMenuRecord } from '@keeco/shared/menu/types';
import { consoleIconNames } from '../../../libraries/console/client/iconNames.ts';

const applications = [
  {
    id: 'tenant.overview',
    group: 'overview',
    order: 0,
    name: '空间首页',
    aliases: ['企业首页'],
    description: '当前空间的调用、Token 与成本概况',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group.workbench,
    pages: [
      {
        id: 'overview',
        label: '首页',
        path: '',
        aliases: ['总览', '总览驾驶舱', '企业首页', '驾驶舱']
      }
    ]
  },
  {
    id: 'tenant.models-and-providers',
    group: 'ai',
    order: 0,
    name: '模型与供应商',
    description: '管理供应商、模型、模型服务和网关安全',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group['ai-resources'],
    pages: [
      {
        id: 'endpoints',
        label: '供应商',
        path: 'endpoints',
        aliases: ['API 网关路由', '网关路由', '供应商接入', '新增供应商']
      },
      {
        id: 'models',
        label: '模型',
        path: 'models',
        aliases: ['模型目录', '新增模型'],
        details: ['models/new']
      },
      {
        id: 'model-services',
        label: '模型服务',
        path: 'model-services',
        aliases: ['停用模型服务', '模型服务连接'],
        permissions: ['api.manage']
      },
      {
        id: 'service-accounts',
        label: '服务账号',
        path: 'service-accounts',
        aliases: ['API Keys', '服务密钥'],
        permissions: ['api.manage']
      },
      {
        id: 'gateway-security',
        label: '网关安全',
        path: 'gateway-security',
        aliases: ['网关安全策略', '安全'],
        permissions: ['api.manage']
      },
      {
        id: 'speech-recognition',
        label: '语音识别',
        path: 'speech-recognition',
        aliases: ['语音', 'ASR', '转写'],
        permissions: ['model.manage']
      }
    ]
  },
  {
    id: 'tenant.agent-apps',
    group: 'ai',
    order: 1,
    name: '智能体与应用',
    description: '发布智能体，编排工作流，管理插件与技能',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group['agent-apps'],
    pages: [
      {
        id: 'agent-center',
        label: '智能体',
        path: 'agent',
        aliases: ['智能体管理', '智能体授权', '发布智能体', '安装智能体'],
        details: ['agent/studio', 'agent/git-studio', 'agent/source-studio']
      },
      {
        id: 'workflows',
        label: '工作流',
        path: 'workflows',
        aliases: ['工作流管理', '流程编排', '工作流版本'],
        details: ['workflow']
      },
      {
        id: 'plugins',
        label: '插件',
        path: 'plugins',
        aliases: ['插件治理', '已安装插件', '插件配置', '停用插件']
      },
      { id: 'skills', label: '技能', path: 'skills', aliases: ['技能管理', '技能版本'] }
    ]
  },
  {
    id: 'tenant.monitoring',
    group: 'operations',
    order: 0,
    name: '监控与排障',
    description: '通过运行监控、会话监控和模型请求排查问题',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group.monitoring,
    pages: [
      {
        id: 'observability',
        label: '运行监控',
        path: 'agent/observability',
        permissions: ['agent.manage'],
        aliases: ['运行记录', '执行观察', '执行轨迹', '运行失败']
      },
      {
        id: 'session-monitor',
        label: '会话监控',
        path: 'session-monitor',
        permissions: ['agent.manage'],
        aliases: ['会话记录']
      },
      {
        id: 'traces',
        label: '模型请求',
        path: 'traces',
        permissions: ['usage.viewAll'],
        aliases: ['链路追踪', '调用链', 'Tracing', '排障'],
        details: ['traces/detail', 'traces/span']
      }
    ]
  },
  {
    id: 'tenant.organization',
    group: 'organization',
    order: 0,
    requiresOrganization: true,
    name: '组织与访问',
    description: '成员、团队与登录记录',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group.organization,
    pages: [
      {
        id: 'users',
        label: '成员',
        path: 'users',
        permissions: ['user.create'],
        aliases: ['用户管理', '成员管理', '邀请成员', '成员角色', '用户']
      },
      { id: 'teams', label: '团队', path: 'teams', aliases: ['团队与成员', '部门'] },
      {
        id: 'login-events',
        label: '登录记录',
        path: 'login-events',
        permissions: ['user.create', 'audit.view']
      }
    ]
  },
  {
    id: 'tenant.devices',
    group: 'organization',
    order: 1,
    name: '设备与终端',
    description: '浏览器、桌面、共享设备与节点配对',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group.devices,
    pages: [
      {
        id: 'interaction-ops',
        label: '浏览器与桌面',
        path: 'interaction-ops',
        permissions: ['sandbox.read']
      },
      {
        id: 'interaction-endpoints',
        label: '浏览器端点',
        path: 'interaction-endpoints',
        aliases: ['企业浏览器端点']
      },
      {
        id: 'interaction-devices',
        label: '共享设备',
        path: 'interaction-devices',
        details: ['starmap'],
        aliases: ['企业共享设备', '织星']
      },
      {
        id: 'node-pairing',
        label: '节点配对',
        path: 'node-pairing',
        aliases: ['配对码', '电脑配对']
      },
      {
        id: 'computer-use-guide',
        label: '电脑操作',
        path: 'computer-use-guide',
        permissions: ['sandbox.read'],
        aliases: ['电脑操作权限', 'Computer Use']
      }
    ]
  },
  {
    id: 'tenant.cost-governance',
    group: 'cost',
    order: 0,
    name: '用量与成本',
    description: '用量分析、预算配额与汇率',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group['cost-governance'],
    pages: [
      {
        id: 'usage',
        label: '用量分析',
        path: 'usage',
        permissions: ['usage.viewAll'],
        aliases: ['用量', '成本', '费用导出', '用量导出']
      },
      {
        id: 'quotas',
        label: '预算与配额',
        path: 'quotas',
        permissions: ['quota.manage'],
        aliases: ['预算', '配额', '限额']
      },
      {
        id: 'exchange-rates',
        label: '汇率',
        path: 'exchange-rates',
        permissions: ['usage.viewAll'],
        aliases: ['汇率管理']
      }
    ]
  },
  {
    id: 'tenant.audit',
    group: 'operations',
    order: 1,
    name: '安全与审计',
    description: '资源授权与企业管理员的操作记录',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group['security-audit'],
    pages: [
      {
        id: 'resource-grants',
        label: '资源授权',
        requiresSharedSpace: true,
        aliases: ['模型授权', '成员授权', '团队授权'],
        path: 'resource-grants',
        permissions: ['capability.policy.manage', 'model.grant']
      },
      {
        id: 'audit',
        label: '审计日志',
        path: 'audit',
        permissions: ['audit.view'],
        aliases: ['操作审计', '操作记录']
      }
    ]
  },
  {
    id: 'tenant.settings',
    group: 'site',
    order: 0,
    name: '空间设置',
    aliases: ['企业设置'],
    description: '企业集成与标签',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: consoleIconNames.group['tenant-settings'],
    pages: [
      {
        id: 'enterprise-integration',
        requiresOrganization: true,
        label: '企业集成',
        path: 'enterprise-integration',
        aliases: ['组织同步', '企业绑定', '邮箱域名', '集成']
      },
      { id: 'tags', label: '标签', path: 'tags', aliases: ['全局标签'] }
    ]
  }
] as const satisfies ConsoleMenuRecord[];

type Application = (typeof applications)[number];
type Page = Application['pages'][number];
export type TenantPageId = Page['id'];
export type TenantApplicationId = Application['id'];

type TenantPage = Omit<ApplicationPage, 'id' | 'permissions'> & {
  id: TenantPageId;
  permissions?: Permission[];
};
type TenantApplication = Omit<ConsoleMenuRecord, 'id' | 'pages'> & {
  id: TenantApplicationId;
  pages: TenantPage[];
};
export const tenantApplications: TenantApplication[] = applications;

export const tenantAliases = {
  '/tenant/gateway-requests': '/tenant/traces',
  '/tenant/roles': '/tenant/users',
  '/tenant/sso': '/tenant/enterprise-integration',
  '/tenant/runtime-policy': '/tenant/sandboxes',
  '/tenant/agent/sorcestudio': '/tenant/agent/source-studio'
};

/** Destination shared by the old settings redirect and desktop window ownership. */
export function legacyTenantSettingsTarget(section: string): string {
  switch (section) {
    case 'appearance':
    case 'account':
    case 'about':
      return `/settings?section=${section}`;
    case 'help-feedback':
      return '/settings?section=access';
    case 'default-initial-password':
      return '/tenant/users';
    case 'access':
      return '/tenant/resource-grants';
    case 'speech-recognition':
      return '/tenant/speech-recognition';
    default:
      return '/tenant/enterprise-integration';
  }
}

const organizationPages = new Set(
  tenantApplications.flatMap((app) =>
    app.pages
      .filter((page) => app.requiresOrganization || page.requiresOrganization)
      .map((page) => page.path)
  )
);

const sharedSpacePages = new Set(
  tenantApplications.flatMap((app) =>
    app.pages.filter((page) => page.requiresSharedSpace).map((page) => page.path)
  )
);

export function availableInSpace(key: string, kind?: 'personal' | 'team' | 'organization') {
  if (kind === 'personal' && sharedSpacePages.has(key)) return false;
  return !(kind === 'personal' || kind === 'team') || !organizationPages.has(key);
}
