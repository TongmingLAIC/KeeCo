import { randomUUID } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool, PoolClient } from 'pg';
import { postgresTransactionEngine } from '@keeco/storage';
import { purgePersonalSpaceIn } from './identity-store.js';
import { purgePersonalHostData } from './personal-space-purge.js';

export interface AccountClosureBlocker {
  code: 'last_administrator' | 'unsupported_membership' | 'historical_cleanup_unresolved';
  contextId?: string;
  tenantId?: string;
}
export interface AccountClosurePreview {
  personalSpaces: { contextId: string; tenantId: string }[];
  sharedMemberships: { contextId: string; tenantId: string; kind: string }[];
  blockers: AccountClosureBlocker[];
  sharedHistoryRetained: true;
}
export interface AccountClosureReceipt {
  id: string;
  status: 'pending_bytes' | 'completed';
}
export class AccountClosureError extends Error {
  readonly statusCode = 409;
  readonly code = 'account_closure_blocked';
  constructor(readonly blockers: AccountClosureBlocker[]) {
    super('Account closure requires ownership handover or pending migration cleanup');
  }
}
export class ClosureTenantLockUnavailable extends Error {}

interface Membership {
  user_id: string;
  tenant_id: string;
  kind: string | null;
  status: string;
}

/** The caller already holds the account lock. Sorted tenants serialize two
 * owners closing accounts that share several spaces. Member locks also cover
 * legacy status/role writers, which must finish before the ownership recheck. */
export async function previewAccountClosure(
  client: PoolClient,
  accountId: string
): Promise<AccountClosurePreview> {
  // Distinguish contention on the shared tenant from a generic statement timeout.
  // Each of the two attempts may wait at most 3s for an individual tenant lock.
  const limit = await client.query<{ previous: string }>(
    `SELECT setting AS previous, set_config('lock_timeout', LEAST(NULLIF(setting::int,0),3000)::text, true)
     FROM pg_settings WHERE name='lock_timeout'`
  );
  try {
    await client.query(
      `SELECT t.id FROM identity_tenants t WHERE t.id IN
       (SELECT tenant_id FROM identity_account_memberships WHERE account_id=$1)
       ORDER BY t.id FOR UPDATE`,
      [accountId]
    );
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '55P03')
      throw new ClosureTenantLockUnavailable('Account closure tenant lock unavailable', {
        cause: error
      });
    throw error;
  }
  await client.query("SELECT set_config('lock_timeout',$1,true)", [limit.rows[0]!.previous]);
  await client.query(
    `SELECT u.id FROM identity_users u WHERE u.tenant_id IN
     (SELECT tenant_id FROM identity_account_memberships WHERE account_id=$1)
     ORDER BY u.tenant_id,u.id FOR UPDATE`,
    [accountId]
  );
  const memberships = await client.query<Membership>(
    `SELECT m.user_id,m.tenant_id,m.status,t.kind FROM identity_account_memberships m
     LEFT JOIN identity_tenants t ON t.id=m.tenant_id
     WHERE m.account_id=$1 ORDER BY m.tenant_id,m.user_id`,
    [accountId]
  );
  const preview: AccountClosurePreview = {
    personalSpaces: [],
    sharedMemberships: [],
    blockers: [],
    sharedHistoryRetained: true
  };
  for (const member of memberships.rows) {
    const context = { contextId: member.user_id, tenantId: member.tenant_id };
    if (member.kind === 'personal') {
      preview.personalSpaces.push(context);
      continue;
    }
    if (member.tenant_id === '' || !['team', 'organization'].includes(member.kind ?? '')) {
      preview.blockers.push({ code: 'unsupported_membership', ...context });
      continue;
    }
    preview.sharedMemberships.push({ ...context, kind: member.kind! });
    if (member.status !== 'linked') continue;
    const roles = await client.query<{ user_id: string; account_id: string; active: boolean }>(
      `SELECT u.id AS user_id,m.account_id,(u.status='active' AND a.status='active') AS active
       FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id AND m.status='linked'
       JOIN identity_accounts a ON a.id=m.account_id
       WHERE u.tenant_id=$1 AND EXISTS (
         SELECT 1 FROM identity_user_roles ur JOIN identity_roles r ON r.id=ur.role_id
         WHERE ur.user_id=u.id AND r.code='tenant_admin' AND NOT r.deleted)`,
      [member.tenant_id]
    );
    if (
      roles.rows.some((role) => role.user_id === member.user_id) &&
      !roles.rows.some((role) => role.account_id !== accountId && role.active)
    )
      preview.blockers.push({ code: 'last_administrator', ...context });
  }
  const unresolved = await client.query(
    "SELECT 1 FROM personal_space_deletions WHERE status='pending_bytes' AND target_account_id IS NULL LIMIT 1"
  );
  if (unresolved.rowCount) preview.blockers.push({ code: 'historical_cleanup_unresolved' });
  return preview;
}

/** Credential/session proof and password version have already been checked in
 * this transaction. Shared authors remain stable; their login authority ends. */
export async function closeAccountInTransaction(
  client: PoolClient,
  accountId: string
): Promise<{ id: string; deletionIds: string[] }> {
  const preview = await previewAccountClosure(client, accountId);
  if (preview.blockers.length) throw new AccountClosureError(preview.blockers);
  for (const personal of preview.personalSpaces) {
    await postgresTransactionEngine(client).transact((tx) =>
      purgePersonalSpaceIn(
        tx,
        {
          userId: personal.contextId,
          tenantId: personal.tenantId,
          purgedAt: new Date().toISOString()
        },
        purgePersonalHostData
      )
    );
  }
  for (const shared of preview.sharedMemberships) {
    await client.query(
      `UPDATE identity_account_memberships SET status='left',left_at=COALESCE(left_at,now()) WHERE user_id=$1`,
      [shared.contextId]
    );
    await client.query(
      "UPDATE identity_users SET status='archived',password_hash=$2,updated_at=now() WHERE id=$1",
      [shared.contextId, `unusable:closed:${randomUUID()}`]
    );
    await client.query('DELETE FROM identity_sessions WHERE user_id=$1', [shared.contextId]);
    if (shared.kind === 'team')
      await client.query('UPDATE identity_team_spaces SET version=version+1 WHERE tenant_id=$1', [
        shared.tenantId
      ]);
    await client.query(
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
       VALUES ($1,NULL,'account',$2,'account.closure.leave','identity_user',$3,'{}',now())`,
      [shared.tenantId, accountId, shared.contextId]
    );
  }
  const id = newEntityId();
  await client.query('INSERT INTO identity_account_closures(id,account_id) VALUES ($1,$2)', [
    id,
    accountId
  ]);
  const deletions = await client.query<{ deletion_id: string }>(
    `INSERT INTO identity_account_closure_deletions(closure_id,deletion_id)
     SELECT $1,id FROM personal_space_deletions WHERE target_account_id=$2 RETURNING deletion_id`,
    [id, accountId]
  );
  await client.query('DELETE FROM identity_account_sessions WHERE account_id=$1', [accountId]);
  await client.query('DELETE FROM identity_account_credentials WHERE account_id=$1', [accountId]);
  // Account-owned memory is independent of tenant membership. Only explicit
  // account closure removes it; version and command rows cascade with the head.
  await client.query('DELETE FROM memory_records WHERE owner_account_id=$1', [accountId]);
  await client.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [accountId]);
  await client.query(
    `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
     VALUES ('',NULL,'account',$1,'account.closed','account',$1,$2,now())`,
    [accountId, JSON.stringify({ closureId: id })]
  );
  return { id, deletionIds: deletions.rows.map((row) => row.deletion_id) };
}

export async function readAccountClosure(
  db: Pool,
  id: string
): Promise<AccountClosureReceipt | null> {
  const result = await db.query<AccountClosureReceipt>(
    `SELECT c.id,CASE WHEN EXISTS (
      SELECT 1 FROM identity_account_closure_deletions link
      JOIN personal_space_deletions d ON d.id=link.deletion_id
      WHERE link.closure_id=c.id AND d.status<>'completed'
    ) THEN 'pending_bytes' ELSE 'completed' END AS status
    FROM identity_account_closures c WHERE c.id=$1`,
    [id]
  );
  return result.rows[0] ?? null;
}
