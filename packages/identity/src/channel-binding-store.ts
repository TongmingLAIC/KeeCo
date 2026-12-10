import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import {
  type EnterpriseChannelProvider,
  type ExternalIdentityBinding,
  type ExternalIdentityBindingRepository
} from './channel-binding.js';

function mapRow(row: Record<string, EngineValue>): ExternalIdentityBinding {
  return {
    tenantId: String(row['tenant_id']),
    userId: String(row['identity_user_id']),
    provider: String(row['provider']) as EnterpriseChannelProvider,
    openId: String(row['open_id']),
    displayNameSnapshot: String(row['display_name_snapshot']),
    boundAt: new Date(String(row['bound_at']))
  };
}

/**
 * Channel bindings over identity_external_identities. A channel account maps
 * to exactly one platform user, keyed by (provider, open_id), and a user holds
 * at most one binding per provider; the tenant comes from the bound user.
 */
export class SqlExternalIdentityBindingRepository implements ExternalIdentityBindingRepository {
  constructor(private readonly engine: StorageEngine) {}

  async findByOpenId(
    provider: EnterpriseChannelProvider,
    openId: string
  ): Promise<ExternalIdentityBinding | null> {
    const row = (
      await this.engine.query(
        `SELECT e.identity_user_id, e.provider, e.open_id, e.display_name_snapshot, e.bound_at,
                u.tenant_id
           FROM identity_external_identities e
           JOIN identity_users u ON u.id = e.identity_user_id
          WHERE e.provider = ? AND e.open_id = ?
          LIMIT 1`,
        [provider, openId]
      )
    ).rows[0];
    return row === undefined ? null : mapRow(row);
  }

  async bind(binding: ExternalIdentityBinding): Promise<ExternalIdentityBinding> {
    const [, inserted] = await this.engine.transaction([
      // Re-binding a different channel account moves the binding instead of accumulating aliases.
      {
        sql: 'DELETE FROM identity_external_identities WHERE provider = ? AND identity_user_id = ?',
        params: [binding.provider, binding.userId]
      },
      {
        sql: `INSERT INTO identity_external_identities
                (id, identity_user_id, legacy_user_id, provider, open_id, union_id,
                 email_snapshot, display_name_snapshot, external_org_id, bound_at)
              VALUES (?, ?, '', ?, ?, '', '', ?, '', ?)
              ON CONFLICT (provider, open_id) DO UPDATE SET
                identity_user_id = excluded.identity_user_id,
                display_name_snapshot = excluded.display_name_snapshot,
                bound_at = excluded.bound_at
              RETURNING bound_at`,
        params: [
          newEntityId(),
          binding.userId,
          binding.provider,
          binding.openId,
          binding.displayNameSnapshot,
          binding.boundAt.toISOString()
        ]
      }
    ]);
    const row = inserted?.rows[0];
    if (row === undefined) throw new Error('identity: channel binding insert returned no row');
    return { ...binding, boundAt: new Date(String(row['bound_at'])) };
  }
}
