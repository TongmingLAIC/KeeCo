import type { RoleCode } from '../domain';

export type Permission =
  | 'capability.policy.manage'
  | 'tenant.manage'
  | 'license.manage'
  | 'workspace.access'
  | 'team.manage'
  | 'api.manage'
  | 'user.create'
  | 'user.suspend'
  | 'user.delete'
  | 'model.manage'
  | 'model.grant'
  | 'agent.runtime.start'
  | 'agent.runtime.stop'
  | 'workspace.content.manage'
  | 'quota.manage'
  | 'agent.manage'
  | 'usage.viewAll'
  | 'usage.viewSelf'
  | 'audit.view'
  | 'platform.catalog.manage'
  | 'platform.audit.view'
  | 'sandbox.read'
  | 'sandbox.operate'
  | 'sandbox.diagnose'
  | 'sandbox.repair'
  | 'sandbox.runtime.delete'
  | 'sandbox.data.archive'
  | 'sandbox.data.purge'
  | 'sandbox.fleet.operate'
  | 'agent_package.read'
  | 'agent_package.write'
  | 'agent_package.debug'
  | 'agent_package.publish'
  | 'workflow.author';

/**
 * 角色 → 权限映射表。前端负责入口可见性，后端负责最终授权。
 * v1 简化：每个角色拥有一组固定权限，不做动态授予。
 */
export const rolePermissions: Record<RoleCode, Permission[]> = {
  system_admin: [
    'capability.policy.manage',
    'tenant.manage',
    'license.manage',
    'workspace.access',
    'team.manage',
    'api.manage',
    'user.create',
    'user.suspend',
    'user.delete',
    'model.manage',
    'model.grant',
    'agent.runtime.start',
    'agent.runtime.stop',
    'workspace.content.manage',
    'quota.manage',
    'agent.manage',
    'usage.viewAll',
    'usage.viewSelf',
    'audit.view',
    'platform.catalog.manage',
    'platform.audit.view',
    'sandbox.read',
    'sandbox.operate',
    'sandbox.diagnose',
    'sandbox.repair',
    'sandbox.runtime.delete',
    'sandbox.data.archive',
    'sandbox.data.purge',
    'sandbox.fleet.operate',
    'agent_package.read',
    'agent_package.write',
    'agent_package.debug',
    'agent_package.publish'
  ],
  license_admin: ['tenant.manage', 'license.manage', 'audit.view'],
  platform_operator: [
    'tenant.manage',
    'workspace.access',
    'agent.runtime.start',
    'agent.runtime.stop',
    'audit.view',
    'sandbox.read',
    'sandbox.diagnose',
    'sandbox.repair',
    'sandbox.fleet.operate'
  ],
  platform_auditor: ['audit.view', 'platform.audit.view'],
  tenant_admin: [
    'capability.policy.manage',
    'workspace.access',
    'team.manage',
    'api.manage',
    'user.create',
    'user.suspend',
    'user.delete',
    'model.manage',
    'model.grant',
    'agent.runtime.start',
    'agent.runtime.stop',
    'workspace.content.manage',
    'quota.manage',
    'agent.manage',
    'usage.viewAll',
    'usage.viewSelf',
    'audit.view',
    'sandbox.read',
    'sandbox.operate',
    'sandbox.diagnose',
    'sandbox.repair',
    'sandbox.fleet.operate',
    'agent_package.read',
    'agent_package.write',
    'agent_package.debug',
    'agent_package.publish'
  ],
  api_admin: ['workspace.access', 'api.manage', 'usage.viewAll'],
  model_admin: ['workspace.access', 'model.manage', 'model.grant', 'usage.viewAll'],
  usage_admin: ['workspace.access', 'quota.manage', 'usage.viewAll', 'usage.viewSelf'],
  team_owner: ['workspace.access', 'team.manage', 'usage.viewAll', 'usage.viewSelf'],
  member: ['usage.viewSelf', 'workflow.author']
};

/** 当前用户是否具有给定权限（多角色取并集）。 */
export function hasPermission(roles: RoleCode[], perm: Permission): boolean {
  return roles.some((role) => rolePermissions[role]?.includes(perm));
}

/** 角色优先级，用于登录后落地路径选择（高 → 低）。 */
const rolePriority: RoleCode[] = [
  'system_admin',
  'license_admin',
  'platform_operator',
  'platform_auditor',
  'tenant_admin',
  'api_admin',
  'model_admin',
  'usage_admin',
  'team_owner',
  'member'
];

export function primaryRole(roles: RoleCode[]): RoleCode | undefined {
  for (const role of rolePriority) {
    if (roles.includes(role)) return role;
  }
  return roles[0];
}
