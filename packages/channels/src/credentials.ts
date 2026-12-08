import type { StorageEngine } from '@keeco/storage/driver';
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

export class SqlChannelCredentialsReader implements ChannelCredentialsReader {
  constructor(private readonly engine: StorageEngine) {}

  async resolve(
    provider: ChannelProvider,
    scope?: ChannelCredentialScope
  ): Promise<ChannelCredentialsView | null> {
    const tenantId = scope?.tenantId ?? null;
    const { rows } = await this.engine.query(
      `SELECT tenant_id, provider, app_id, app_secret, verification_token,
              bot_open_id, encrypt_key, group_mentions, timestamp_window_sec, agent_id
         FROM channel_credentials WHERE provider = ? AND (CAST(? AS TEXT) IS NULL OR tenant_id = ?) ORDER BY tenant_id`,
      [provider, tenantId, tenantId]
    );
    if (rows.length === 0) return null;
    if (rows.length > 1)
      throw new ChannelError(
        'channel_event_credentials',
        'Channel credentials are ambiguous for this provider.'
      );
    const row = rows[0]!;
    return {
      tenantId: String(row['tenant_id']),
      provider: row['provider'] as ChannelProvider,
      appId: String(row['app_id']),
      appSecret: String(row['app_secret']),
      verificationToken: String(row['verification_token']),
      botOpenId: String(row['bot_open_id']),
      encryptKey: String(row['encrypt_key']),
      groupMentions: row['group_mentions'] === 1,
      timestampWindowSec: Number(row['timestamp_window_sec']),
      agentId: Number(row['agent_id'])
    };
  }
}
