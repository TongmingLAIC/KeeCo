import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { authorizationBasisRefSchema, type AuthorizationBasisRef } from '@keeco/contracts';
import { bindIdentityGovernanceEvidence, readIdentityRoleBindings } from './governance-bindings.js';
import {
  identityGovernanceAuthoritySchema,
  identityGovernanceReceipt,
  verifyIdentityGovernanceEvidence,
  type IdentityGovernanceReceipt
} from './governance-evidence.js';
import { accountSubjectActive, readUser } from './identity-store.js';
import {
  directoryStorage,
  isTenantRoleTemplate,
  PERMISSION_DEFINITIONS,
  type DirectoryTx,
  type EffectiveAccess,
  type GovernanceSubject,
  type IdentityAuditEntry,
  type IdentityAuditWriter,
  type IdentityTransactor,
  type PermissionDirectoryEntry,
  type RoleDirectoryEntry,
  type RoleDirectoryStore,
  type RoleScope,
  type TenantKind,
  type TenantRoleAssignmentInput,
  type TenantRoleDefinitionInput,
  type TenantStatusView
} from './role-directory.js';

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;

/*
 * Effective roles and permissions are the UNION of direct bindings and active
 * tenant-scope custom-role templates. The template branches fail closed: the
 * mapped role must be tenant-scoped and live, so a corrupted tenant-role row
 * (platform-role or unknown template) contributes nothing at read time.
 * The platform anchor '' has no tenant row: direct bindings only.
 */
const EFFECTIVE_ROLES_SQL = `
  SELECT effective.code FROM (
    SELECT r.code
    FROM identity_roles r
    JOIN identity_user_roles ur ON ur.role_id = r.id
    JOIN identity_users u ON u.id = ur.user_id
    WHERE u.tenant_id = ? AND u.id = ? AND u.status <> 'archived' AND NOT r.deleted
    UNION
    SELECT mapped.code
    FROM identity_tenant_role_assignments assignment
    JOIN identity_tenant_roles role
      ON role.id = assignment.role_id
     AND role.tenant_id = assignment.tenant_id
     AND role.status = 'active'
    JOIN identity_roles mapped
      ON mapped.code = role.permission_template
     AND mapped.scope = 'tenant'
     AND NOT mapped.deleted
    WHERE assignment.tenant_id = ?
      AND assignment.user_id = ?
      AND assignment.status = 'active'
      AND assignment.scope = 'tenant'
      AND role.permission_template <> 'none'
  ) effective
  ORDER BY effective.code`;

const EFFECTIVE_PERMISSIONS_SQL = `
  SELECT effective.code FROM (
    SELECT p.code
    FROM identity_permissions p
    JOIN identity_role_permissions rp ON rp.permission_id = p.id
    JOIN identity_user_roles ur ON ur.role_id = rp.role_id
    JOIN identity_roles r ON r.id = ur.role_id AND NOT r.deleted
    JOIN identity_users u ON u.id = ur.user_id
    WHERE u.tenant_id = ? AND u.id = ? AND u.status <> 'archived'
    UNION
    SELECT permission.code
    FROM identity_tenant_role_assignments assignment
    JOIN identity_tenant_roles tenant_role
      ON tenant_role.id = assignment.role_id
     AND tenant_role.tenant_id = assignment.tenant_id
     AND tenant_role.status = 'active'
    JOIN identity_roles mapped_role
      ON mapped_role.code = tenant_role.permission_template
     AND mapped_role.scope = 'tenant'
     AND NOT mapped_role.deleted
    JOIN identity_role_permissions mapped_grant ON mapped_grant.role_id = mapped_role.id
    JOIN identity_permissions permission ON permission.id = mapped_grant.permission_id
    WHERE assignment.tenant_id = ?
      AND assignment.user_id = ?
      AND assignment.status = 'active'
      AND assignment.scope = 'tenant'
      AND tenant_role.permission_template <> 'none'
  ) effective
  ORDER BY effective.code`;

/*
 * A governance subject is locked tenant row first, then user row, the order
 * membership and closure writers lock them in. Each lock is a write of the
 * row itself, so every writer of that row waits for this transaction.
 */
const LOCK_GOVERNANCE_TENANT_SQL = `
  UPDATE identity_tenants SET status = status
  WHERE id = (SELECT u.tenant_id FROM identity_users u WHERE u.id = ?)`;

const LOCK_GOVERNANCE_SUBJECT_SQL = 'UPDATE identity_users SET status = status WHERE id = ?';

function toRoleEntry(row: Row): RoleDirectoryEntry {
  return {
    id: String(row['id']),
    code: String(row['code']),
    name: String(row['name']),
    scope: String(row['scope']) as RoleScope,
    createdAt: String(row['created_at'])
  };
}

function toPermissionEntry(row: Row): PermissionDirectoryEntry {
  const code = String(row['code']);
  const name = String(row['name']);
  return {
    id: String(row['id']),
    code,
    name:
      code === 'capability.policy.manage' && name === 'Manage enterprise agent delegation policies'
        ? (PERMISSION_DEFINITIONS.find((entry) => entry.code === code)?.name ?? name)
        : name,
    createdAt: String(row['created_at'])
  };
}

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ');

/** Directory transactions are transactions of the identity database's engine. */
export class SqlIdentityTransactor implements IdentityTransactor {
  constructor(private readonly engine: StorageEngine) {}

  within<T>(work: (tx: DirectoryTx) => Promise<T>): Promise<T> {
    return this.engine.transact((storage) =>
      work({ directoryTx: 'identity-directory-tx', storage })
    );
  }
}

/** The role/permission directory over the identity tables. */
export class SqlRoleDirectoryStore implements RoleDirectoryStore {
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private reader(tx: DirectoryTx | undefined): Reader {
    return tx === undefined ? this.engine : directoryStorage(tx, 'SqlRoleDirectoryStore');
  }

  private writer(tx: DirectoryTx): StorageTransaction {
    return directoryStorage(tx, 'SqlRoleDirectoryStore');
  }

  /** Evidence for current original bindings; callers still use the original authorization decision. */
  governanceEvidence(tenantId: string, userId: string, tx?: DirectoryTx) {
    const db = this.reader(tx);
    return readIdentityRoleBindings(db, tenantId, userId, (ref) =>
      readIdentityGovernanceEvidence(db, ref)
    );
  }

  async governanceAuthority(tenantId: string, userId: string, tx?: DirectoryTx) {
    const db = this.reader(tx);
    const bindings = await this.governanceEvidence(tenantId, userId, tx);
    const codes = [...new Set(bindings.map((binding) => binding.roleCode))];
    const rows =
      codes.length === 0
        ? []
        : (
            await db.query(
              `SELECT r.id, r.code, r.scope, p.id AS permission_id, p.code AS permission_code
               FROM identity_roles r
               LEFT JOIN identity_role_permissions rp ON rp.role_id = r.id
               LEFT JOIN identity_permissions p ON p.id = rp.permission_id
               WHERE r.code IN (${placeholders(codes.length)}) AND NOT r.deleted
               ORDER BY r.id, p.id`,
              codes
            )
          ).rows;
    const roles: { id: string; code: string; scope: string; permissions: unknown[] }[] = [];
    for (const row of rows) {
      let role = roles.at(-1);
      if (role?.id !== String(row['id']))
        roles.push(
          (role = {
            id: String(row['id']),
            code: String(row['code']),
            scope: String(row['scope']),
            permissions: []
          })
        );
      if (row['permission_id'] !== null)
        role.permissions.push({
          id: String(row['permission_id']),
          code: String(row['permission_code'])
        });
    }
    return identityGovernanceAuthoritySchema.parse({ bindings, roles });
  }

  async listRoles(): Promise<RoleDirectoryEntry[]> {
    const result = await this.engine.query(
      'SELECT id, code, name, scope, created_at FROM identity_roles WHERE NOT deleted ORDER BY code'
    );
    return result.rows.map(toRoleEntry);
  }

  async listPermissions(): Promise<PermissionDirectoryEntry[]> {
    const result = await this.engine.query(
      'SELECT id, code, name, created_at FROM identity_permissions ORDER BY code'
    );
    return result.rows.map(toPermissionEntry);
  }

  async getRolesByCodes(codes: readonly string[], tx?: DirectoryTx): Promise<RoleDirectoryEntry[]> {
    if (codes.length === 0) return [];
    const result = await this.reader(tx).query(
      `SELECT id, code, name, scope, created_at FROM identity_roles
       WHERE code IN (${placeholders(codes.length)}) AND NOT deleted ORDER BY code`,
      [...codes]
    );
    return result.rows.map(toRoleEntry);
  }

  async getPermissionByCode(code: string): Promise<PermissionDirectoryEntry | null> {
    const row = (
      await this.engine.query(
        'SELECT id, code, name, created_at FROM identity_permissions WHERE code = ?',
        [code]
      )
    ).rows[0];
    return row ? toPermissionEntry(row) : null;
  }

  async effectiveAccess(
    tenantId: string,
    userId: string,
    tx?: DirectoryTx
  ): Promise<EffectiveAccess> {
    const db = this.reader(tx);
    const params = [tenantId, userId, tenantId, userId];
    const roles = await db.query(EFFECTIVE_ROLES_SQL, params);
    const permissions = await db.query(EFFECTIVE_PERMISSIONS_SQL, params);
    return {
      roles: roles.rows.map((row) => String(row['code'])),
      permissions: permissions.rows.map((row) => String(row['code']))
    };
  }

  async effectivePermissions(
    tenantId: string,
    userId: string,
    tx?: DirectoryTx
  ): Promise<string[]> {
    // One statement: the authorize() decision reads a single consistent snapshot.
    const result = await this.reader(tx).query(EFFECTIVE_PERMISSIONS_SQL, [
      tenantId,
      userId,
      tenantId,
      userId
    ]);
    return result.rows.map((row) => String(row['code']));
  }

  async getTenantStatus(tenantId: string, tx?: DirectoryTx): Promise<TenantStatusView> {
    const row = (
      await this.reader(tx).query('SELECT status FROM identity_tenants WHERE id = ?', [tenantId])
    ).rows[0];
    return row ? (String(row['status']) as TenantStatusView) : null;
  }

  async getTenantKind(tenantId: string, tx?: DirectoryTx): Promise<TenantKind | null> {
    const row = (
      await this.reader(tx).query('SELECT kind FROM identity_tenants WHERE id = ?', [tenantId])
    ).rows[0];
    const kind = row?.['kind'];
    return kind === null || kind === undefined ? null : (String(kind) as TenantKind);
  }

  async governanceSubject(userId: string, tx: DirectoryTx): Promise<GovernanceSubject | null> {
    const db = this.writer(tx);
    const user = await readUser(db, userId);
    if (!user) return null;
    return {
      id: user.id,
      tenantId: user.tenantId,
      status: user.status,
      accountActive: await accountSubjectActive(db, user.id)
    };
  }

  async lockGovernanceSubject(userId: string, tx: DirectoryTx): Promise<boolean> {
    const db = this.writer(tx);
    await db.query(LOCK_GOVERNANCE_TENANT_SQL, [userId]);
    return (await db.query(LOCK_GOVERNANCE_SUBJECT_SQL, [userId])).changes > 0;
  }

  /**
   * Delete + insert under the target's locks: two replacements of one user
   * never leave the union of both sets. An empty set succeeds only when
   * bindings existed, and a short insert (unknown or deleted role, user not
   * in the tenant) fails the whole call. The `roles` projection is rewritten
   * from the binding rows, never from the input.
   */
  async replaceUserRoles(input: {
    tenantId: string;
    userId: string;
    roleIds: readonly string[];
    tx: DirectoryTx;
  }): Promise<void> {
    const { tenantId, userId, roleIds } = input;
    const db = this.writer(input.tx);
    await db.query(LOCK_GOVERNANCE_TENANT_SQL, [userId]);
    if ((await db.query(LOCK_GOVERNANCE_SUBJECT_SQL, [userId])).changes === 0)
      throw new Error('User not found');
    const deleted = await db.query(
      `DELETE FROM identity_user_roles WHERE user_id IN (
         SELECT u.id FROM identity_users u WHERE u.tenant_id = ? AND u.id = ? AND u.status <> 'archived')`,
      [tenantId, userId]
    );
    if (roleIds.length === 0 && deleted.changes === 0) throw new Error('User not found');
    if (roleIds.length > 0) {
      const inserted = await db.query(
        `INSERT INTO identity_user_roles (user_id, role_id)
         SELECT u.id, r.id FROM identity_users u
         JOIN identity_roles r ON r.id IN (${placeholders(roleIds.length)}) AND NOT r.deleted
         WHERE u.tenant_id = ? AND u.id = ? AND u.status <> 'archived'`,
        [...roleIds, tenantId, userId]
      );
      if (inserted.changes !== roleIds.length) throw new Error('Unknown role id or user');
    }
    const bound = await db.query(
      `SELECT r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id = ur.role_id
       WHERE ur.user_id = ?`,
      [userId]
    );
    const projected = await db.query(
      'UPDATE identity_users SET roles = ?, updated_at = ? WHERE id = ?',
      [
        JSON.stringify(bound.rows.map((row) => String(row['code'])).sort()),
        this.now().toISOString(),
        userId
      ]
    );
    if (projected.changes === 0) throw new Error('User not found');
  }

  /** A role id already owned by another tenant is never taken over. */
  async defineTenantRole(input: TenantRoleDefinitionInput, tx: DirectoryTx): Promise<void> {
    if (input.tenantId === '') throw new Error('tenant id required for tenant roles');
    if (!isTenantRoleTemplate(input.permissionTemplate))
      throw new Error(`invalid permission template: ${input.permissionTemplate}`);
    const result = await this.writer(tx).query(
      `INSERT INTO identity_tenant_roles (id, tenant_id, name, permission_template, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         name = excluded.name,
         permission_template = excluded.permission_template,
         status = excluded.status
       WHERE identity_tenant_roles.tenant_id = excluded.tenant_id`,
      [
        input.id,
        input.tenantId,
        input.name,
        input.permissionTemplate,
        input.status,
        this.now().toISOString()
      ]
    );
    if (result.changes !== 1) throw new Error('tenant_role_scope_mismatch');
  }

  async assignTenantRole(input: TenantRoleAssignmentInput, tx: DirectoryTx): Promise<void> {
    if (input.tenantId === '') throw new Error('tenant id required for tenant role assignments');
    await this.writer(tx).query(
      `INSERT INTO identity_tenant_role_assignments (tenant_id, user_id, role_id, scope, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, user_id, role_id) DO UPDATE SET
         scope = excluded.scope,
         status = excluded.status`,
      [
        input.tenantId,
        input.userId,
        input.roleId,
        input.scope,
        input.status,
        this.now().toISOString()
      ]
    );
  }
}

/** Internal history read. The caller must authorize access; no current rights are inferred. */
export async function readIdentityGovernanceEvidence(db: Reader, ref: AuthorizationBasisRef) {
  const parsed = authorizationBasisRefSchema.safeParse(structuredClone(ref));
  if (!parsed.success || parsed.data.authority !== 'account' || parsed.data.domain !== 'identity')
    return null;
  ref = parsed.data;
  const row = (
    await db.query(
      `SELECT tenant_id, actor_user_id, action, resource_type, resource_id, payload, created_at
       FROM identity_audit_log WHERE id = ? AND tenant_id = ? AND actor_user_id = ?`,
      [ref.id, ref.scope.tenantId, ref.scope.userId]
    )
  ).rows[0];
  if (!row) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(String(row['payload']));
  } catch {
    return null;
  }
  return verifyIdentityGovernanceEvidence(ref, {
    tenantId: String(row['tenant_id']),
    actorUserId: String(row['actor_user_id']),
    action: String(row['action']),
    resourceType: String(row['resource_type']),
    resourceId: String(row['resource_id']),
    payload: payload as IdentityAuditEntry['payload'],
    at: String(row['created_at'])
  });
}

export const identityAuditLogTable = defineTable({
  name: 'identity_audit_log',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    actor_user_id: { type: 'text', nullable: true },
    actor_kind: { type: 'text' },
    actor_subject_id: { type: 'text', nullable: true },
    action: { type: 'text' },
    resource_type: { type: 'text' },
    resource_id: { type: 'text' },
    payload: { type: 'json' },
    ip_address: { type: 'text', nullable: true },
    user_agent: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'identity_audit_log_tenant_time_idx', columns: ['tenant_id', 'created_at'] }]
});

/**
 * Persistent audit, strictly on the caller's directory transaction: an audit
 * row that could land outside it is not atomic with the mutation it witnesses.
 * A governance entry binds its receipt to the facts it witnessed in the same
 * transaction, or the transaction fails.
 */
export class SqlIdentityAuditWriter implements IdentityAuditWriter {
  async record(entry: IdentityAuditEntry, tx: DirectoryTx): Promise<IdentityGovernanceReceipt> {
    const storage = directoryStorage(tx, 'SqlIdentityAuditWriter');
    entry = structuredClone(entry);
    const id = newEntityId();
    await storage.query(
      `INSERT INTO identity_audit_log
         (id, tenant_id, actor_user_id, action, resource_type, resource_id, ip_address, user_agent, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        entry.tenantId,
        entry.actorUserId,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        entry.ipAddress ?? null,
        entry.userAgent ?? null,
        JSON.stringify(entry.payload),
        entry.at
      ]
    );
    const receipt = identityGovernanceReceipt(id, entry);
    if (receipt.status === 'recorded') {
      const snapshot = await readIdentityGovernanceEvidence(storage, receipt.basis);
      if (!snapshot) throw new Error('identity_governance_evidence_changed');
      await bindIdentityGovernanceEvidence(storage, receipt.basis, snapshot);
      if (!(await readIdentityGovernanceEvidence(storage, receipt.basis)))
        throw new Error('identity_governance_evidence_changed');
    }
    return receipt;
  }

  /** Internal history read over `db`, an engine or an open transaction. */
  readGovernanceEvidence(db: Reader, ref: AuthorizationBasisRef) {
    return readIdentityGovernanceEvidence(db, ref);
  }
}
