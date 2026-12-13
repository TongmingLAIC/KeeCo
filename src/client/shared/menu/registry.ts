import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '../applications/catalog';
import {
  Activity,
  Bot,
  Boxes,
  Building2,
  ChartColumn,
  Gauge,
  Globe2,
  MonitorCog,
  Palette,
  ScrollText,
  Settings,
  ShieldCheck,
  UserRoundCog,
  WalletCards
} from 'lucide-react';
import type {
  ApplicationPage,
  DesktopMenuApplication,
  DesktopMenuGroup,
  ManagementScope
} from './types';

/**
 * 管理与个人应用及页面的权威注册表；数量由 menuApplications/countRegistryPages 派生。
 * 管理页面的名称、路径与分组和管理端侧栏一致（menu.test 校验）。
 */

const platformApplications: DesktopMenuApplication[] = [
  {
    id: 'platform.overview',
    name: '平台首页',
    description: '平台调用、节点状态与入驻企业概况',
    scope: 'platform',
    icon: { glyph: Gauge },
    entrancePermissions: ['tenant.manage'],
    pages: [{ id: 'overview', label: '首页', path: '', aliases: ['平台总览', '总览'] }]
  },
  {
    id: 'platform.tenants',
    name: '企业',
    description: '创建、停用与配置入驻企业',
    scope: 'platform',
    icon: { glyph: Building2 },
    entrancePermissions: ['tenant.manage'],
    pages: [
      {
        id: 'workspaces',
        label: '企业',
        path: 'workspaces',
        aliases: ['租户', '工作区', '租户 / 工作区']
      }
    ]
  },
  {
    id: 'platform.ai-resources',
    name: '模型规格',
    description: '社区模型库中的标准模型规格，只读',
    scope: 'platform',
    icon: { glyph: Boxes },
    entrancePermissions: ['platform.catalog.manage'],
    pages: [
      {
        id: 'model-specs',
        label: '模型规格',
        path: 'model-specs',
        aliases: ['标准模型资产', '模型资产']
      }
    ]
  },
  {
    id: 'platform.operations',
    name: '运行与运维',
    description: '平台服务实例与执行隔离环境',
    scope: 'platform',
    icon: { glyph: Activity },
    entrancePermissions: ['tenant.manage'],
    pages: [
      {
        id: 'instances',
        label: '服务实例',
        path: 'instances',
        permissions: ['tenant.manage'],
        aliases: ['实例与运行时', '实例']
      },
      {
        id: 'sandboxes',
        label: '隔离环境',
        path: 'sandboxes',
        permissions: ['tenant.manage'],
        aliases: ['Sandbox 治理', '沙箱']
      }
    ]
  },
  {
    id: 'platform.cost-governance',
    name: '平台用量分析',
    description: '跨企业的调用、Token 与成本',
    scope: 'platform',
    icon: { glyph: ChartColumn },
    entrancePermissions: ['tenant.manage'],
    pages: [
      {
        id: 'usage',
        label: '用量分析',
        path: 'usage',
        permissions: ['tenant.manage'],
        aliases: ['平台用量', '用量', '成本']
      }
    ]
  },
  {
    id: 'platform.audit',
    name: '平台审计日志',
    description: '平台管理员的身份与授权操作记录',
    scope: 'platform',
    icon: { glyph: ScrollText },
    entrancePermissions: ['platform.audit.view'],
    pages: [{ id: 'audit', label: '审计日志', path: 'audit', aliases: ['平台审计'] }]
  },
  {
    id: 'platform.login-hosts',
    name: '域名与登录',
    description: '登录域名与登录方式',
    scope: 'platform',
    icon: { glyph: Globe2 },
    entrancePermissions: ['tenant.manage'],
    pages: [
      {
        id: 'login-hosts',
        label: '域名与登录',
        path: 'login-hosts',
        aliases: ['域名与准入', '域名', '登录域名']
      }
    ]
  },
  {
    id: 'platform.branding',
    name: '网站外观',
    description: '品牌、站点外观与上传资源',
    scope: 'platform',
    icon: { glyph: Palette },
    entrancePermissions: ['tenant.manage'],
    pages: [
      {
        id: 'branding',
        label: '网站外观',
        path: 'branding',
        aliases: ['网站外观设置', '品牌', '外观设置']
      }
    ]
  }
];

const tenantApplications: DesktopMenuApplication[] = [
  {
    id: 'tenant.overview',
    name: '企业首页',
    description: '企业的调用、Token 与成本概况',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: Gauge },
    pages: [{ id: 'overview', label: '首页', path: '', aliases: ['总览', '总览驾驶舱', '驾驶舱'] }]
  },
  {
    id: 'tenant.models-and-providers',
    name: '模型与供应商',
    description: '供应商、模型、模型服务与请求排障',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: Boxes },
    pages: [
      {
        id: 'endpoints',
        label: '供应商',
        path: 'endpoints',
        aliases: ['API 网关路由', '网关路由', '供应商接入']
      },
      {
        id: 'models',
        label: '模型',
        path: 'models',
        aliases: ['模型目录'],
        details: ['models/new']
      },
      {
        id: 'model-services',
        label: '模型服务',
        path: 'model-services',
        permissions: ['api.manage']
      },
      {
        id: 'traces',
        label: '模型请求',
        path: 'traces',
        aliases: ['链路追踪', '调用链', 'Tracing', '排障'],
        details: ['traces/detail', 'traces/span']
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
    name: '智能体与应用',
    description: '智能体、工作流、插件与技能',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: Bot },
    pages: [
      {
        id: 'agent-center',
        label: '智能体',
        path: 'agent',
        aliases: ['智能体管理'],
        details: ['agent/studio', 'agent/git-studio', 'agent/source-studio']
      },
      {
        id: 'workflows',
        label: '工作流',
        path: 'workflows',
        aliases: ['工作流管理', '流程编排'],
        details: ['workflow']
      },
      {
        id: 'observability',
        label: '运行监控',
        path: 'agent/observability',
        aliases: ['运行记录', '执行观察']
      },
      { id: 'session-monitor', label: '会话监控', path: 'session-monitor' },
      { id: 'plugins', label: '插件', path: 'plugins', aliases: ['插件治理'] },
      { id: 'skills', label: '技能', path: 'skills', aliases: ['技能管理'] }
    ]
  },
  {
    id: 'tenant.organization',
    name: '组织与访问',
    description: '成员、团队与登录记录',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: UserRoundCog },
    pages: [
      {
        id: 'users',
        label: '成员',
        path: 'users',
        permissions: ['user.create'],
        aliases: ['用户管理', '成员管理', '用户']
      },
      { id: 'teams', label: '团队', path: 'teams', aliases: ['团队与成员'] },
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
    name: '设备与终端',
    description: '浏览器、桌面、共享设备与节点配对',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: MonitorCog },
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
        aliases: ['企业共享设备']
      },
      { id: 'node-pairing', label: '节点配对', path: 'node-pairing' },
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
    name: '用量与成本',
    description: '用量分析、预算配额与汇率',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: WalletCards },
    pages: [
      {
        id: 'usage',
        label: '用量分析',
        path: 'usage',
        permissions: ['usage.viewAll'],
        aliases: ['用量', '成本']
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
    name: '安全与审计',
    description: '能力策略与企业管理员的操作记录',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: ShieldCheck },
    pages: [
      {
        id: 'capability-policies',
        label: '能力策略',
        path: 'capability-policies',
        permissions: ['capability.policy.manage']
      },
      {
        id: 'audit',
        label: '审计日志',
        path: 'audit',
        permissions: ['audit.view'],
        aliases: ['操作审计']
      }
    ]
  },
  {
    id: 'tenant.settings',
    name: '企业设置',
    description: '企业集成与标签',
    scope: 'tenant',
    requiresTenant: true,
    entrancePermissions: ['workspace.access'],
    icon: { glyph: Settings },
    pages: [
      {
        id: 'enterprise-integration',
        label: '企业集成',
        path: 'enterprise-integration',
        aliases: ['组织同步', '集成']
      },
      { id: 'tags', label: '标签', path: 'tags', aliases: ['全局标签'] }
    ]
  }
];

const personalApplications: DesktopMenuApplication[] = [
  {
    id: 'personal.center',
    get name() {
      return applicationCatalog.profile.name;
    },
    get description() {
      return applicationCatalog.profile.description;
    },
    scope: 'personal',
    icon: { glyph: applicationCatalog.profile.icon },
    pages: [
      {
        id: 'overview',
        get label() {
          return interfaceCopy('概览');
        },
        path: '/profile',
        aliases: ['个人概览', '账户']
      },
      {
        id: 'token',
        get label() {
          return interfaceCopy('Token 用量');
        },
        path: '/profile/token',
        accountOnly: true,
        aliases: ['Token', '令牌用量']
      },
      {
        id: 'billing',
        get label() {
          return interfaceCopy('费用账单');
        },
        path: '/profile/billing',
        accountOnly: true,
        aliases: ['账单', '费用']
      },
      {
        id: 'model-access',
        get label() {
          return interfaceCopy('模型接入');
        },
        path: '/profile/model-access',
        aliases: ['个人模型']
      },
      {
        id: 'api-keys',
        label: 'API Keys',
        path: '/profile/api-keys',
        aliases: ['API Key', '密钥']
      },
      {
        id: 'devices',
        get label() {
          return interfaceCopy('登录设备');
        },
        path: '/profile/devices',
        accountOnly: true,
        aliases: ['设备管理', '主设备', '在线设备']
      }
    ]
  }
];

/** 管理端注册表的全部大菜单应用。 */
export const menuApplications: DesktopMenuApplication[] = [
  ...platformApplications,
  ...tenantApplications,
  ...personalApplications
];

/**
 * 按功能范畴组织的展示目录；工作应用、个人中心优先。分组可以混合不同
 * 管理范围，权限与路由仍由各应用的 scope 决定。系统入口引用现有桌面应用 ID。
 */
export const menuGroups: DesktopMenuGroup[] = [
  {
    id: 'group.work',
    name: '工作应用',
    applicationIds: [
      'files',
      'knowledge',
      'memory',
      'agents',
      'matters',
      'market',
      'session',
      'automation',
      'conversion'
    ]
  },
  {
    id: 'group.personal',
    name: '个人中心',
    applicationIds: ['personal.center', 'settings', 'notifications']
  },
  {
    id: 'group.overview',
    name: '运营总览',
    applicationIds: ['tenant.overview', 'platform.overview']
  },
  {
    id: 'group.organization',
    name: '组织与空间',
    applicationIds: ['tenant.organization', 'tenant.devices', 'platform.tenants']
  },
  {
    id: 'group.ai',
    name: 'AI 与应用管理',
    applicationIds: ['tenant.models-and-providers', 'tenant.agent-apps', 'platform.ai-resources']
  },
  {
    id: 'group.cost',
    name: '用量与成本',
    applicationIds: ['tenant.cost-governance', 'platform.cost-governance']
  },
  {
    id: 'group.operations',
    name: '运行与审计',
    applicationIds: ['platform.operations', 'tenant.audit', 'platform.audit']
  },
  {
    id: 'group.site',
    name: '设置',
    applicationIds: ['tenant.settings', 'platform.login-hosts', 'platform.branding']
  }
];

export function menuApplicationById(id: string): DesktopMenuApplication | undefined {
  return menuApplications.find((application) => application.id === id);
}

export function menuApplicationsForScope(scope: ManagementScope): DesktopMenuApplication[] {
  return menuApplications.filter((application) => application.scope === scope);
}

/** 注册表页面总数——结构校验与验收统计用。 */
export function countRegistryPages(): number {
  return menuApplications.reduce((total, application) => total + application.pages.length, 0);
}

export type { ApplicationPage, DesktopMenuApplication, DesktopMenuGroup };
