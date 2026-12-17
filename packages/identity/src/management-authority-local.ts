import type { StorageTransaction } from '@keeco/storage/driver';
import type { LocalOwner } from './local-owner-store.js';
import {
  managementTenantKind,
  type ManagementAuthority,
  type ManagementScope,
  type ManagementTenantKind
} from './management-sessions.js';
import { ROLE_PERMISSION_GRANTS } from './role-directory.js';

/** Trusted authentication facts, never parsed from request parameters. */
export interface LocalManagementAuthentication {
  ownerId: string;
  userId: string;
  tenantId: string;
  sessionId: string;
  sourceTokenHash: string;
}

/** Host policy is independent of storage. Ownership never grants access to another installation. */
export class LocalOwnerManagementAuthority implements ManagementAuthority<LocalManagementAuthentication> {
  constructor(
    private readonly currentOwner: () => Promise<LocalOwner | null>,
    private readonly organizations: () => Promise<
      { id: string; name: string; kind?: string }[]
    > = async () => []
  ) {}
  subjectKey(source: LocalManagementAuthentication) {
    return source.ownerId;
  }
  async holdGrant(
    tx: StorageTransaction,
    source: LocalManagementAuthentication,
    scope: ManagementScope
  ) {
    if (!scope.kind || scope.userId !== source.userId || scope.tenantId === source.tenantId)
      return null;
    const { rows } = await tx.query(
      "SELECT id FROM identity_tenants WHERE id=? AND kind=? AND status='active'",
      [scope.tenantId, scope.kind]
    );
    return rows.length === 1
      ? { ...scope, roles: ['tenant_admin'], permissions: ROLE_PERMISSION_GRANTS.tenant_admin! }
      : null;
  }
  async scopes(source: LocalManagementAuthentication) {
    const owner = await this.currentOwner();
    if (
      !owner ||
      owner.ownerId !== source.ownerId ||
      owner.userId !== source.userId ||
      owner.tenantId !== source.tenantId
    )
      return [];
    const tenantScope = (
      tenantId: string,
      name: string,
      kind: ManagementTenantKind
    ): ManagementScope & { permissions: readonly string[] } => ({
      tenantId,
      userId: owner.userId,
      name,
      roles: ['tenant_admin'],
      permissions: ROLE_PERMISSION_GRANTS.tenant_admin!,
      kind
    });
    return [
      tenantScope(owner.tenantId, owner.deviceName, 'personal'),
      ...(await this.organizations()).flatMap((tenant) => {
        if (tenant.id === owner.tenantId) return [];
        const kind = managementTenantKind(tenant.kind);
        return kind && kind !== 'personal' ? [tenantScope(tenant.id, tenant.name, kind)] : [];
      }),
      {
        tenantId: '',
        userId: owner.userId,
        name: '平台管理',
        roles: ['system_admin'],
        permissions: ROLE_PERMISSION_GRANTS.system_admin!
      }
    ];
  }
  async permits(scope: ManagementScope, permission: string) {
    const owner = await this.currentOwner();
    if (
      !owner ||
      owner.userId !== scope.userId ||
      (scope.tenantId !== '' &&
        scope.tenantId !== owner.tenantId &&
        !(await this.organizations()).some((tenant) => tenant.id === scope.tenantId))
    )
      return false;
    return ROLE_PERMISSION_GRANTS[
      scope.tenantId === '' ? 'system_admin' : 'tenant_admin'
    ]!.includes(permission);
  }
}
