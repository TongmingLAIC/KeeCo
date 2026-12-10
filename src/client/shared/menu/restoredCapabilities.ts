import type { Permission } from '../auth/rbac';
import type { ManagementScope } from './types';

/** Required management tasks previously hidden because their service contracts were incomplete.
 * Keep purpose and readiness separate. This metadata never grants API access.
 */
export interface RestoredManagementCapability {
  scope: Exclude<ManagementScope, 'personal'>;
  path: string;
  key: string;
  applicationId: string;
  group: 'workbench' | 'operations' | 'cost-governance';
  name: string;
  status: string;
  permissions?: Permission[];
  aliases?: string[];
  /** Enterprise workspace administration; never applies to a local-only owner. */
  enterpriseWorkspace?: boolean;
}

const operations = [
  {
    path: 'instances',
    name: '实例与运行时',
    status: '当前无法查询实例状态和监控数据。'
  },
  {
    path: 'sandboxes',
    name: 'Sandbox 治理',
    aliases: ['沙箱', '隔离环境'],

    status: '当前无法查询、诊断或管理隔离环境。'
  },
  {
    path: 'capacity',
    name: '容量与调度',
    status: '当前无法查询节点容量或调整任务调度。'
  },
  {
    path: 'observability',
    name: '可观测与告警',
    status: '当前无法查询服务指标或处理告警。'
  },
  {
    path: 'runtime-events',
    name: '运行事件追踪',
    status: '当前无法查询运行事件。可在智能体运行监控或模型请求中查看相关记录。'
  }
];

export const restoredManagementCapabilities: RestoredManagementCapability[] = [
  {
    scope: 'platform',
    path: '',
    key: 'overview',
    applicationId: 'platform.overview',
    group: 'workbench',
    name: '平台总览',
    status: '当前无法查询平台统计和运行状态。',
    permissions: ['tenant.manage']
  },
  ...(['platform', 'tenant'] as const).flatMap((scope): RestoredManagementCapability[] => [
    {
      scope,
      path: 'risks',
      key: 'risks',
      applicationId: `${scope}.overview`,
      group: 'workbench',
      name: '风险与待办',
      status: '当前无法查询或处理风险与待办。',
      ...(scope === 'platform' ? { permissions: ['tenant.manage'] as Permission[] } : {})
    },
    ...operations.map((item): RestoredManagementCapability => ({
      ...item,
      scope,
      key: item.path,
      applicationId: `${scope}.operations`,
      group: 'operations',
      ...(scope === 'platform'
        ? { permissions: ['tenant.manage'] as Permission[] }
        : item.path === 'sandboxes'
          ? { permissions: ['sandbox.read'] as Permission[] }
          : {})
    }))
  ]),
  {
    scope: 'platform',
    path: 'usage',
    key: 'usage',
    applicationId: 'platform.cost-governance',
    group: 'cost-governance',
    name: '平台用量分析',
    status: '当前无法查询平台总用量。可在企业或个人用量中查看对应记录。',
    permissions: ['tenant.manage']
  },
  {
    scope: 'tenant',
    path: 'quotas',
    key: 'quotas',
    applicationId: 'tenant.cost-governance',
    group: 'cost-governance',
    name: '预算与配额',
    aliases: ['预算', '配额', '限额'],

    status: '当前无法在此管理预算与配额。已有配额可在平台租户管理中查看。',
    permissions: ['quota.manage'],
    enterpriseWorkspace: true
  }
];
