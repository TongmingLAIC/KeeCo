import type { ConsoleMenuRecord } from '@keeco/shared/menu/types';
import { consoleIconNames } from '../../../libraries/console/client/iconNames.ts';

export const platformApplications: ConsoleMenuRecord[] = [
  {
    id: 'platform.overview',
    group: 'overview',
    order: 1,
    name: '平台首页',
    description: '平台调用、节点状态与入驻企业概况',
    scope: 'platform',
    icon: consoleIconNames.page.overview,
    entrancePermissions: ['tenant.manage'],
    pages: [{ id: 'overview', label: '首页', path: '', aliases: ['平台总览', '总览'] }]
  },
  {
    id: 'platform.tenants',
    group: 'organization',
    order: 2,
    name: '企业',
    description: '创建、停用与配置入驻企业',
    scope: 'platform',
    icon: consoleIconNames.page.tenants,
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
    group: 'ai',
    order: 2,
    name: '模型规格',
    description: '社区模型库中的标准模型规格，只读',
    scope: 'platform',
    icon: consoleIconNames.page['model-specs'],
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
    group: 'operations',
    order: 0,
    name: '运行与运维',
    description: '平台服务实例与执行隔离环境',
    scope: 'platform',
    icon: consoleIconNames.group.operations,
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
    group: 'cost',
    order: 1,
    name: '平台用量分析',
    description: '跨企业的调用、Token 与成本',
    scope: 'platform',
    icon: consoleIconNames.page.usage,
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
    group: 'operations',
    order: 2,
    name: '平台审计日志',
    description: '平台管理员的身份与授权操作记录',
    scope: 'platform',
    icon: consoleIconNames.page.audit,
    entrancePermissions: ['platform.audit.view'],
    pages: [{ id: 'audit', label: '审计日志', path: 'audit', aliases: ['平台审计'] }]
  },
  {
    id: 'platform.login-hosts',
    group: 'site',
    order: 1,
    name: '域名与登录',
    description: '登录域名与登录方式',
    scope: 'platform',
    icon: consoleIconNames.page['login-hosts'],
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
    group: 'site',
    order: 2,
    name: '网站外观',
    description: '品牌、站点外观与上传资源',
    scope: 'platform',
    icon: consoleIconNames.page.branding,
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

export const platformAliases = {
  '/center/tenants': '/center/workspaces',
  '/center/feishu-app': '/center/login-hosts'
};
