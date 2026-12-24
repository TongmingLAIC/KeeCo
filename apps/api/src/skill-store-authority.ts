import type { Pool } from 'pg';
import type { WebSkillAuthority } from '@keeco/plugins/composition/bindings/web.skill-publication';
/** Original scope identifies the resource owner; current membership only grants operations. */
export function pgSkillStoreAuthority(
  pool: Pool,
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>
): WebSkillAuthority {
  return {
    async authorize(principal, skill) {
      if (principal.kind !== 'account' || principal.scope.tenantId !== skill.tenantId) return false;
      const linked = await pool.query(
        "SELECT 1 FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3 AND m.status='linked'",
        [principal.accountId, principal.scope.userId, principal.scope.tenantId]
      );
      return linked.rows.length > 0 && authorize(principal.scope, 'workspace.content.manage');
    },
    async owner(creation, skill) {
      if (
        creation.creator.kind !== 'account' ||
        creation.scope.userId !== skill.createdBy ||
        creation.scope.tenantId !== skill.tenantId
      )
        return null;
      const result = await pool.query(
        "SELECT t.kind,a.status AS account_status FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3",
        [creation.creator.id, creation.scope.userId, creation.scope.tenantId]
      );
      const row = result.rows[0];
      return row?.kind === 'personal' && row.account_status === 'active'
        ? creation.creator
        : row?.kind === 'organization' || row?.kind === 'team'
          ? { kind: 'enterprise', id: skill.tenantId }
          : null;
    }
  };
}
