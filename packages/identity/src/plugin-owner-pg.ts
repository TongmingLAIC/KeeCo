import { PluginOwnerUnavailableError, pluginOwnerSchema, type PluginOwner } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';

/** Read only identity facts using the caller's connection or transaction. */
export interface PluginOwnerReader {
  query(
    sql: string,
    values: (string | number | null)[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

const activeOwner = `
  FROM identity_accounts a
  JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active'
  JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=u.id
    AND m.tenant_id=u.tenant_id AND m.status='linked'
  JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active' AND NOT t.sso_required
  LEFT JOIN plugin_account_partitions p ON p.account_id=a.id
  WHERE a.status='active'`;

/** The plugin namespace is private to the account, even when its original
 * owner identity is an organization member. Business resources keep using the real tenant. */
export async function pgAccountPluginContext(pool: Pool, accountId: string) {
  const row = (
    await pool.query<{ user_id: string; partition_id: string | null }>(
      `SELECT u.id AS user_id, COALESCE(p.partition_id::text,
        CASE WHEN t.kind='personal' THEN t.id END) AS partition_id
      ${activeOwner} AND a.id=$1 AND (t.kind='personal' OR a.authentication_mode='account')`,
      [accountId]
    )
  ).rows[0];
  if (!row) return null;
  if (row.partition_id) return { userId: row.user_id, tenantId: row.partition_id };
  const result = await pool.query<{ partition_id: string }>(
    `INSERT INTO plugin_account_partitions(account_id, partition_id) VALUES ($1,$2)
     ON CONFLICT (account_id) DO UPDATE SET account_id=excluded.account_id
     RETURNING partition_id`,
    [accountId, newEntityId()]
  );
  return { userId: row.user_id, tenantId: result.rows[0]!.partition_id };
}

/** Personal plugin management follows the account owner, including spaces with guests. */
export async function pgOwnsPersonalPluginPartition(
  pool: PluginOwnerReader,
  actor: { tenantId: string; userId: string }
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 ${activeOwner} AND u.id=$2 AND
       (CASE WHEN p.partition_id IS NULL THEN t.kind='personal' AND t.id=$1
             ELSE a.authentication_mode='account' AND p.partition_id::text=$1 END)`,
    [actor.tenantId, actor.userId]
  );
  return result.rows.length === 1;
}

/** Resolve the durable resource owner from the configured identity store, never package input. */
export async function pgPluginOwner(
  pool: PluginOwnerReader,
  tenantId: string
): Promise<PluginOwner> {
  const tenant = (
    await pool.query("SELECT kind FROM identity_tenants WHERE id=$1 AND status='active'", [
      tenantId
    ])
  ).rows[0];
  if (!tenant) {
    const account = (
      await pool.query(
        `SELECT a.id AS account_id ${activeOwner}
       AND a.authentication_mode='account' AND p.partition_id::text=$1`,
        [tenantId]
      )
    ).rows[0];
    if (!account) throw new PluginOwnerUnavailableError('Plugin owner is unavailable');
    return pluginOwnerSchema.parse({ kind: 'account', id: account.account_id });
  }
  if (tenant.kind === 'personal') {
    const rows = (
      await pool.query(
        `SELECT DISTINCT m.account_id FROM identity_account_memberships m
       JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' AND a.owner_user_id=m.user_id
       JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
       WHERE m.tenant_id=$1 AND m.status='linked'`,
        [tenantId]
      )
    ).rows;
    if (rows.length !== 1)
      throw new PluginOwnerUnavailableError('Personal plugin owner is ambiguous or unavailable');
    return pluginOwnerSchema.parse({ kind: 'account', id: rows[0]!.account_id });
  }
  return pluginOwnerSchema.parse({
    kind: tenant.kind === 'organization' ? 'enterprise' : tenant.kind,
    id: tenantId
  });
}
