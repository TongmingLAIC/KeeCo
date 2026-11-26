import type { Pool, QueryResultRow } from 'pg';
import { ChannelError, type ChannelProvider } from './types.js';

/**
 * Historical channel credential rows (P19 batches 34/35, migrations
 * 0070+0071). New configuration is a plugin grant in credential_records.
 * This reader still opens a plaintext row when no grant is stored: one row
 * per (tenant, provider) — the full legacy webhook material: app identity,
 * verification token, encrypt key, bot open id, group-admission policy and
 * the signature timestamp window. The webhook ingress carries no tenant
 * context before identity binding, so the decoder resolves the single
 * unambiguous row for a provider:
 *
 *  - zero rows → null → the adapter throws channel_event_credentials (503
 *    channel_event_unavailable) — "not configured" stays honest;
 *  - more than one row → ChannelError channel_event_credentials — an
 *    ambiguous match is never guessed.
 */

export interface ChannelCredentialScope {
  readonly tenantId: string;
  readonly connectionId?: string;
}

export interface ChannelCredentialsView {
  readonly [field: string]: unknown;
  readonly tenantId: string;
  readonly provider: ChannelProvider;
  readonly appId: string;
  readonly appSecret: string;
  readonly verificationToken: string;
  readonly botOpenId: string;
  readonly encryptKey: string;
  readonly groupMentions: boolean;
  /** Legacy TimestampWindowSec; <= 0 disables the replay-window check. */
  readonly timestampWindowSec: number;
  /** Legacy WeCom AgentID; 0 = unset (only the outbound sender needs it). */
  readonly agentId: number;
}

export interface ChannelCredentialsReader {
  /** Null when no row exists; throws ChannelError when ambiguous. */
  resolve(
    provider: ChannelProvider,
    scope?: ChannelCredentialScope
  ): Promise<ChannelCredentialsView | null>;
}

interface CredentialsRow extends QueryResultRow {
  tenant_id: string;
  provider: string;
  app_id: string;
  app_secret: string;
  verification_token: string;
  bot_open_id: string;
  encrypt_key: string;
  group_mentions: boolean;
  timestamp_window_sec: string | number;
  agent_id: string | number;
}

export class PgChannelCredentialsReader implements ChannelCredentialsReader {
  constructor(private readonly pool: Pool) {}

  async resolve(
    provider: ChannelProvider,
    scope?: ChannelCredentialScope
  ): Promise<ChannelCredentialsView | null> {
    const result = await this.pool.query<CredentialsRow>(
      `SELECT tenant_id, provider, app_id, app_secret, verification_token,
              bot_open_id, encrypt_key, group_mentions, timestamp_window_sec, agent_id
         FROM channel_credentials WHERE provider = $1 AND ($2::text IS NULL OR tenant_id=$2) ORDER BY tenant_id`,
      [provider, scope?.tenantId ?? null]
    );
    if (result.rows.length === 0) return null;
    if (result.rows.length > 1)
      throw new ChannelError(
        'channel_event_credentials',
        'Channel credentials are ambiguous for this provider.'
      );
    const row = result.rows[0]!;
    return {
      tenantId: row['tenant_id'],
      provider: row['provider'] as ChannelProvider,
      appId: row['app_id'],
      appSecret: row['app_secret'],
      verificationToken: row['verification_token'],
      botOpenId: row['bot_open_id'],
      encryptKey: row['encrypt_key'],
      groupMentions: row['group_mentions'],
      timestampWindowSec: Number(row['timestamp_window_sec']),
      agentId: Number(row['agent_id'])
    };
  }
}
