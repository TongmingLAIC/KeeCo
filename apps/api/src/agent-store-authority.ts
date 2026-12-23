import type { Pool } from 'pg';
import type { AgentPublicationAuthority } from '@keeco/plugins/composition/libraries/publication/agent';
import type { AgentAuthoringAuthorization } from '@keeco/agent-platform';

/** Original resource scope determines ownership; present actor rights are checked separately. */
export function pgAgentStoreAuthority(
  pool: Pool,
  authorizeAuthoring: AgentAuthoringAuthorization
): AgentPublicationAuthority {
  return {
    async authorize(principal, agent) {
      if (principal.kind !== 'account') return false;
      const linked = await pool.query(
        "SELECT 1 FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3 AND m.status='linked'",
        [principal.accountId, principal.scope.userId, principal.scope.tenantId]
      );
      return linked.rows.length > 0 && authorizeAuthoring(principal.scope, agent);
    },
    async owner(creation, agent) {
      if (
        creation.creator.kind !== 'account' ||
        creation.scope.userId !== agent.createdBy ||
        creation.scope.tenantId !== agent.tenantId
      )
        return null;
      // A retained original membership is historical ownership evidence, not a current grant.
      // In particular, an enterprise artifact does not become orphaned when its creator leaves.
      const result = await pool.query(
        "SELECT t.kind,a.status AS account_status FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3",
        [creation.creator.id, agent.createdBy, agent.tenantId]
      );
      const row = result.rows[0];
      return row?.kind === 'personal' && row.account_status === 'active'
        ? creation.creator
        : row?.kind === 'organization' || row?.kind === 'team'
          ? { kind: 'enterprise', id: agent.tenantId }
          : null;
    }
  };
}
