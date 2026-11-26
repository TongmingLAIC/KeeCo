import type { Pool } from 'pg';
import type { OutboundCipher } from './outbound.js';
import { outboundAad } from './outbound.js';

export interface ChannelRoutingAccount {
  tenantId: string;
  provider: string;
  accountId: string;
  providerConversation: string;
  userId?: string;
  runId?: string;
}
export type ChannelRoutingIdentity = (account: ChannelRoutingAccount) => Promise<string>;
export interface ChannelAccountMigration {
  provider: string;
  /** Application-owned interpretation of legacy external account identifiers. */
  canonicalize(identity: string): string;
}
interface MigrationRow {
  id: string;
  tenant_id: string;
  run_id: string;
  user_id?: string;
  provider: string;
  account_id: string;
  provider_conversation: string;
  created_at: Date;
  collaboration_id: string;
  kind: string;
  delivery_key: string;
  payload_ciphertext: string;
  authorization_key: string;
}
const aad = (tenant: string, provider: string, run: string) =>
  Buffer.from(['channel-account-history', tenant, provider, run].join('\0'));

/** Recovery is transactional: do not rewrite authenticated routing metadata without
 * resealing its payload. Any unreadable row rolls back and keeps the original evidence. */
export async function migrateChannelAccounts(
  pool: Pool,
  cipher: OutboundCipher,
  migrations: readonly ChannelAccountMigration[]
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':channel-account-migration'))"
    );
    for (const migration of migrations) {
      const remember = async (row: MigrationRow, identity: string) => {
        const account = migration.canonicalize(identity);
        if (account === identity) return account;
        const encrypted = await cipher.seal(
          Buffer.from(identity),
          aad(row.tenant_id, migration.provider, row.run_id)
        );
        await db.query(
          `INSERT INTO channel_account_history
          (tenant_id,provider,run_id,account_id,provider_conversation,user_id,identity_ciphertext,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,provider,run_id) DO NOTHING`,
          [
            row.tenant_id,
            migration.provider,
            row.run_id,
            account,
            row.provider_conversation,
            row.user_id ?? '',
            encrypted,
            row.created_at
          ]
        );
        const saved = await db.query(
          'SELECT account_id,identity_ciphertext FROM channel_account_history WHERE tenant_id=$1 AND provider=$2 AND run_id=$3',
          [row.tenant_id, migration.provider, row.run_id]
        );
        const prior = saved.rows[0];
        if (
          !prior ||
          prior.account_id !== account ||
          (
            await cipher.open(
              prior.identity_ciphertext,
              aad(row.tenant_id, migration.provider, row.run_id)
            )
          ).toString('utf8') !== identity
        )
          throw new Error('Conflicting application account history.');
        return account;
      };
      const routes = await db.query<MigrationRow>(
        'SELECT * FROM channel_run_completion_routes WHERE provider=$1 ORDER BY created_at FOR UPDATE',
        [migration.provider]
      );
      for (const row of routes.rows) {
        const account = await remember(row, row.account_id);
        if (account !== row.account_id)
          await db.query('UPDATE channel_run_completion_routes SET account_id=$2 WHERE run_id=$1', [
            row.run_id,
            account
          ]);
      }
      const messages = await db.query<MigrationRow>(
        'SELECT * FROM channel_outbound_messages WHERE provider=$1 ORDER BY created_at FOR UPDATE',
        [migration.provider]
      );
      for (const row of messages.rows) {
        const account = await remember(row, row.account_id);
        if (account === row.account_id) continue;
        const identity = {
          tenantId: row.tenant_id,
          collaborationId: row.collaboration_id,
          runId: row.run_id,
          provider: row.provider,
          accountId: row.account_id,
          providerConversation: row.provider_conversation,
          kind: row.kind,
          deliveryKey: row.delivery_key,
          ...(row.authorization_key ? { authorizationKey: row.authorization_key } : {})
        };
        const payload = await cipher.open(row.payload_ciphertext, outboundAad(identity));
        const sealed = await cipher.seal(payload, outboundAad({ ...identity, accountId: account }));
        await db.query(
          'UPDATE channel_outbound_messages SET account_id=$2,payload_ciphertext=$3 WHERE id=$1',
          [row.id, account, sealed]
        );
      }
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function channelRoutingIdentity(pool: Pool, cipher: OutboundCipher): ChannelRoutingIdentity {
  return async (account) => {
    const result = await pool.query(
      `SELECT run_id,identity_ciphertext FROM channel_account_history
      WHERE tenant_id=$1 AND provider=$2 AND account_id=$3 AND provider_conversation=$4
        AND (($5::text IS NOT NULL AND run_id=$5) OR ($6::text IS NOT NULL AND user_id=$6))
      ORDER BY (run_id=$5) DESC NULLS LAST,created_at DESC,run_id DESC LIMIT 1`,
      [
        account.tenantId,
        account.provider,
        account.accountId,
        account.providerConversation,
        account.runId ?? null,
        account.userId ?? null
      ]
    );
    const row = result.rows[0];
    return row
      ? (
          await cipher.open(
            row.identity_ciphertext,
            aad(account.tenantId, account.provider, row.run_id)
          )
        ).toString('utf8')
      : account.accountId;
  };
}
