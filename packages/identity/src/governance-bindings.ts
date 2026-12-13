import type { EngineValue, StorageTransaction } from '@keeco/storage/driver';
import { authorizationBasisRefSchema, type AuthorizationBasisRef } from '@keeco/contracts';
import { authorizationSnapshotDigest } from './authorization-evidence.js';
import type {
  IdentityGovernanceSnapshot,
  IdentityRoleBindingEvidence
} from './governance-evidence.js';

type Reader = Pick<StorageTransaction, 'query'>;
type Resolve = (ref: AuthorizationBasisRef) => Promise<IdentityGovernanceSnapshot | null>;

function json(value: EngineValue | undefined): unknown {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const digest = (value: EngineValue | undefined) => authorizationSnapshotDigest(json(value));

/** Part of the original audit transaction, never an independent grant writer. */
export async function bindIdentityGovernanceEvidence(
  tx: Reader,
  basis: AuthorizationBasisRef,
  snapshot: IdentityGovernanceSnapshot
): Promise<void> {
  let result;
  let expected = 1;
  const stored = JSON.stringify(basis);
  if (snapshot.action === 'identity.roles.replace') {
    // The bindings were written by this transaction, so nobody else changes them before it commits.
    const roles = (
      await tx.query(
        `SELECT r.id, r.code, r.scope FROM identity_user_roles ur
         JOIN identity_users u ON u.id = ur.user_id
         JOIN identity_roles r ON r.id = ur.role_id AND NOT r.deleted
         WHERE u.tenant_id = ? AND u.id = ? AND u.status <> 'archived' ORDER BY r.id`,
        [snapshot.tenantId, snapshot.resourceId]
      )
    ).rows;
    const ordered = [...snapshot.command.resolvedRoles].sort((a, b) => a.id.localeCompare(b.id));
    if (
      authorizationSnapshotDigest(roles.map(({ id, code, scope }) => ({ id, code, scope }))) !==
      authorizationSnapshotDigest(ordered)
    )
      throw new Error('identity_governance_binding_changed');
    expected = roles.length;
    result = await tx.query(
      'UPDATE identity_user_roles SET governance_basis = ? WHERE user_id = ? RETURNING governance_basis',
      [stored, snapshot.resourceId]
    );
  } else if (snapshot.action === 'identity.tenant_role.define') {
    result = await tx.query(
      `UPDATE identity_tenant_roles SET governance_basis = ?
       WHERE tenant_id = ? AND id = ? AND name = ? AND permission_template = ? AND status = 'active'
       RETURNING governance_basis`,
      [
        stored,
        snapshot.tenantId,
        snapshot.resourceId,
        snapshot.command.name,
        snapshot.command.permissionTemplate
      ]
    );
  } else {
    result = await tx.query(
      `UPDATE identity_tenant_role_assignments SET governance_basis = ?
       WHERE tenant_id = ? AND role_id = ? AND user_id = ? AND scope = ? AND status = 'active'
       AND EXISTS (SELECT 1 FROM identity_tenant_roles r
         WHERE r.id = identity_tenant_role_assignments.role_id
           AND r.tenant_id = identity_tenant_role_assignments.tenant_id AND r.status = 'active')
       AND EXISTS (SELECT 1 FROM identity_users u
         WHERE u.id = identity_tenant_role_assignments.user_id
           AND u.tenant_id = identity_tenant_role_assignments.tenant_id AND u.status = 'active')
       RETURNING governance_basis`,
      [
        stored,
        snapshot.tenantId,
        snapshot.resourceId,
        snapshot.command.userId,
        snapshot.command.scope
      ]
    );
  }
  const want = authorizationSnapshotDigest(basis);
  if (
    expected === 0 ||
    result.rows.length !== expected ||
    result.rows.some((row) => digest(row['governance_basis']) !== want)
  )
    throw new Error('identity_governance_binding_changed');
  // A trigger may clear what RETURNING reported. Verify the stored facts.
  const persisted =
    snapshot.action === 'identity.roles.replace'
      ? await tx.query(
          `SELECT ur.governance_basis, r.id, r.code, r.scope FROM identity_user_roles ur
           JOIN identity_users u ON u.id = ur.user_id AND u.tenant_id = ?
           JOIN identity_roles r ON r.id = ur.role_id AND NOT r.deleted
           WHERE ur.user_id = ? ORDER BY r.id`,
          [snapshot.tenantId, snapshot.resourceId]
        )
      : snapshot.action === 'identity.tenant_role.define'
        ? await tx.query(
            `SELECT governance_basis FROM identity_tenant_roles
             WHERE tenant_id = ? AND id = ? AND name = ? AND permission_template = ? AND status = 'active'`,
            [
              snapshot.tenantId,
              snapshot.resourceId,
              snapshot.command.name,
              snapshot.command.permissionTemplate
            ]
          )
        : await tx.query(
            `SELECT governance_basis FROM identity_tenant_role_assignments
             WHERE tenant_id = ? AND role_id = ? AND user_id = ? AND scope = ? AND status = 'active'`,
            [
              snapshot.tenantId,
              snapshot.resourceId,
              snapshot.command.userId,
              snapshot.command.scope
            ]
          );
  if (
    persisted.rows.length !== expected ||
    persisted.rows.some((row) => digest(row['governance_basis']) !== want)
  )
    throw new Error('identity_governance_binding_changed');
  if (
    snapshot.action === 'identity.roles.replace' &&
    authorizationSnapshotDigest(
      persisted.rows.map(({ id, code, scope }) => ({ id, code, scope }))
    ) !==
      authorizationSnapshotDigest(
        [...snapshot.command.resolvedRoles].sort((a, b) => a.id.localeCompare(b.id))
      )
  )
    throw new Error('identity_governance_binding_changed');
}

/** Current original binding facts plus verified audit references. This does not decide permission. */
export async function readIdentityRoleBindings(
  db: Reader,
  tenantId: string,
  userId: string,
  read: Resolve
): Promise<IdentityRoleBindingEvidence[]> {
  const rows = (
    await db.query(
      `SELECT 'direct' AS kind, r.id AS role_id, r.code, r.scope AS role_scope,
         CAST(ur.governance_basis AS TEXT) AS assignment_basis, CAST(NULL AS TEXT) AS definition_basis,
         CAST(NULL AS TEXT) AS role_name, CAST(NULL AS TEXT) AS template
       FROM identity_user_roles ur JOIN identity_users u ON u.id = ur.user_id
       JOIN identity_roles r ON r.id = ur.role_id AND NOT r.deleted
       WHERE u.tenant_id = ? AND u.id = ? AND u.status = 'active'
       UNION ALL
       SELECT 'tenant-role', r.id, mapped.code, mapped.scope, CAST(a.governance_basis AS TEXT),
         CAST(r.governance_basis AS TEXT), r.name, r.permission_template
       FROM identity_tenant_role_assignments a
       JOIN identity_users u ON u.id = a.user_id AND u.tenant_id = a.tenant_id AND u.status = 'active'
       JOIN identity_tenant_roles r ON r.id = a.role_id AND r.tenant_id = a.tenant_id AND r.status = 'active'
       JOIN identity_roles mapped ON mapped.code = r.permission_template AND mapped.scope = 'tenant' AND NOT mapped.deleted
       WHERE a.tenant_id = ? AND a.user_id = ? AND a.status = 'active' AND a.scope = 'tenant'
       ORDER BY kind, role_id`,
      [tenantId, userId, tenantId, userId]
    )
  ).rows;
  const resolve = async (raw: EngineValue | undefined) => {
    const parsed = authorizationBasisRefSchema.safeParse(json(raw));
    if (!parsed.success) return null;
    const snapshot = await read(parsed.data);
    return snapshot?.tenantId === tenantId ? { basis: parsed.data, snapshot } : null;
  };
  const bindings: IdentityRoleBindingEvidence[] = [];
  for (const row of rows) {
    const kind = row['kind'] === 'direct' ? 'direct' : 'tenant-role';
    const roleId = String(row['role_id']);
    const code = String(row['code']);
    const assignment = await resolve(row['assignment_basis']);
    const refs: AuthorizationBasisRef[] = [];
    let recorded: boolean;
    if (kind === 'direct') {
      const s = assignment?.snapshot;
      recorded = !!(
        s?.action === 'identity.roles.replace' &&
        s.resourceId === userId &&
        s.command.resolvedRoles.some(
          (r) => r.id === roleId && r.code === code && r.scope === row['role_scope']
        )
      );
      if (recorded) refs.push(assignment!.basis);
    } else {
      const definition = await resolve(row['definition_basis']);
      const s = assignment?.snapshot,
        d = definition?.snapshot;
      const assignmentMatches =
        s?.action === 'identity.tenant_role.assign' &&
        s.resourceId === roleId &&
        s.command.userId === userId &&
        s.command.scope === 'tenant';
      const definitionMatches =
        d?.action === 'identity.tenant_role.define' &&
        d.resourceId === roleId &&
        d.command.name === row['role_name'] &&
        d.command.permissionTemplate === row['template'];
      if (assignmentMatches) refs.push(assignment!.basis);
      if (definitionMatches) refs.push(definition!.basis);
      recorded = !!(assignmentMatches && definitionMatches);
    }
    bindings.push({
      kind,
      roleId,
      roleCode: code,
      status: recorded ? 'recorded' : 'incomplete',
      basis: refs
    });
  }
  return bindings;
}
