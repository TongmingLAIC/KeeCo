import type { Pool, PoolClient } from 'pg';

export const enterpriseResourceKinds = ['Agent', 'Skill', 'Plugin', 'Mcp', 'Workflow'] as const;

export interface EnterpriseResourceRef {
  readonly kind: (typeof enterpriseResourceKinds)[number];
  readonly id: string;
}

export function enterpriseResourceKey(ref: EnterpriseResourceRef): string {
  return `${ref.kind}:${ref.id}`;
}

/** The caller supplies a verified account. An individual grant belongs to its
 * original membership, even if a directory ID is later linked again. */
export async function matchedEnterpriseResourceGrants(
  db: Pool | PoolClient,
  accountId: string,
  tenantId: string,
  resources: readonly EnterpriseResourceRef[]
): Promise<Map<string, string>> {
  if (!accountId || !tenantId || !resources.length) return new Map();
  const lock = 'release' in db;
  const result = await db.query<EnterpriseResourceRef & { grant_id: string }>(
    `SELECT g.kind,g.resource_id AS id,g.id AS grant_id
     FROM identity_accounts a
     JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
     JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
     JOIN identity_tenants t ON t.id=m.tenant_id AND t.kind IN ('organization','team')
       AND t.status='active' AND NOT t.sso_required
     JOIN enterprise_resource_grants g ON g.tenant_id=m.tenant_id AND g.revoked_at IS NULL
     JOIN unnest($3::text[],$4::text[]) wanted(kind,id) ON wanted.kind=g.kind AND wanted.id=g.resource_id
     WHERE a.id=$1 AND a.status='active' AND m.tenant_id=$2 AND (
       (g.scope='tenant' AND g.subject_id=t.id) OR
       (g.scope='user' AND g.subject_id=u.id AND g.subject_account_id=a.id
         AND g.subject_linked_at=m.linked_at_epoch) OR
       (g.scope='team' AND EXISTS (
         SELECT FROM teams team JOIN team_members tm ON tm.team_id=team.id
         WHERE team.id=g.subject_id AND team.tenant_id=t.id AND team.status='active'
           AND NOT team.deleted AND tm.user_id=u.id ${lock ? 'FOR SHARE OF team,tm' : ''}
       ))
     ) AND (g.resource_binding IS NULL OR EXISTS (
       SELECT FROM enterprise_grant_resources r
       WHERE r.tenant_id=g.tenant_id AND r.kind=g.kind AND r.id=g.resource_id AND r.binding=g.resource_binding
     ))
     ORDER BY g.id ${lock ? 'FOR SHARE OF a,m,u,t,g' : ''}`,
    [accountId, tenantId, resources.map((r) => r.kind), resources.map((r) => r.id)]
  );
  return new Map(result.rows.map((row) => [enterpriseResourceKey(row), row.grant_id]));
}

export async function allowedEnterpriseResources(
  db: Pool | PoolClient,
  accountId: string,
  tenantId: string,
  resources: readonly EnterpriseResourceRef[]
): Promise<Set<string>> {
  return new Set(
    (await matchedEnterpriseResourceGrants(db, accountId, tenantId, resources)).keys()
  );
}

/** A user-scoped installation is never delegated by an enterprise grant. A
 * replacement membership cannot inherit the previous holder's installation. */
export async function ownedResourceInstallations(
  db: Pool | PoolClient,
  accountId: string,
  tenantId: string,
  resources: readonly EnterpriseResourceRef[]
): Promise<Set<string>> {
  const candidates = resources.filter((r) => r.kind === 'Plugin' || r.kind === 'Mcp');
  if (!accountId || !tenantId || !candidates.length) return new Set();
  const result = await db.query<EnterpriseResourceRef>(
    `SELECT i.kind,i.id FROM identity_accounts a
     JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
     JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
     JOIN identity_tenants t ON t.id=m.tenant_id AND t.kind IN ('organization','team')
       AND t.status='active' AND NOT t.sso_required
     JOIN enterprise_installation_resources i ON i.tenant_id=t.id AND i.owner_user_id=u.id AND i.created_at>=m.linked_at
     JOIN unnest($3::text[],$4::text[]) wanted(kind,id) ON wanted.kind=i.kind AND wanted.id=i.id
     WHERE a.id=$1 AND a.status='active' AND m.tenant_id=$2
     ${'release' in db ? 'FOR SHARE OF a,m,u,t' : ''}`,
    [accountId, tenantId, candidates.map((r) => r.kind), candidates.map((r) => r.id)]
  );
  return new Set(result.rows.map(enterpriseResourceKey));
}

const releaseJoin = `FROM agent_releases r
  JOIN agent_revisions v ON v.tenant_id=r.tenant_id AND v.agent_id=r.agent_id AND v.id=r.revision_id
  LEFT JOIN agent_release_revocations x ON x.tenant_id=r.tenant_id AND x.release_id=r.id`;
// Catalog availability ends when either the release or its approving decision is revoked.
const available = `(x.id IS NULL AND v.revision_digest=r.revision_digest
  AND EXISTS (SELECT 1 FROM agent_admission_decisions d WHERE d.tenant_id=v.tenant_id
    AND d.id=v.decision_id AND d.agent_id=v.agent_id AND d.candidate_id=v.candidate_id AND d.outcome='approved')
  AND NOT EXISTS (SELECT 1 FROM agent_admission_decisions d WHERE d.tenant_id=v.tenant_id
    AND d.supersedes_decision_id=v.decision_id AND d.outcome='revoked'))`;
const visibleToMember = `(g.config->'visibility'->>'scope'='tenant' OR
  (g.config->'visibility'->>'scope'='private' AND g.config->>'ownerUserId'=$3) OR
  (g.config->'visibility'->>'scope'='users' AND g.config->'visibility'->'userIds' ? $3))`;

export const agentCardReleaseSql = Object.freeze({ releaseJoin, available, visibleToMember });

/** Card visibility further restricts an authenticated member's resource grants. */
export async function visibleAgentCardReleaseIds(
  pool: Pool | PoolClient,
  actor: { tenantId: string; userId: string },
  refs: readonly { id: string; agentId: string }[]
): Promise<Set<string>> {
  if (!refs.length) return new Set<string>();
  const result = await pool.query<{ id: string }>(
    `SELECT r.id ${releaseJoin}
     JOIN agent_center_grants g ON g.tenant_id=r.tenant_id AND g.grant_key=r.agent_id AND g.config->>'releaseId'=r.id
     JOIN agent_installations i ON i.tenant_id=r.tenant_id AND i.agent_id=r.agent_id AND i.release_id=r.id
     JOIN unnest($2::text[],$4::text[]) wanted(id,agent_id) ON wanted.id=r.id AND wanted.agent_id=r.agent_id
     WHERE r.tenant_id=$1 AND r.audience='store' AND i.status='installed'
       AND g.provider='native-agent' AND g.enabled AND ${available} AND ${visibleToMember}
       ${'release' in pool ? 'FOR SHARE OF g,i' : ''}`,
    [actor.tenantId, refs.map((r) => r.id), actor.userId, refs.map((r) => r.agentId)]
  );
  return new Set(result.rows.map((r) => r.id));
}
