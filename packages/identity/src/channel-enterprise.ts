import type { StorageEngine } from '@keeco/storage/driver';
import type {
  ChannelEnterpriseTenantReader,
  EnterpriseChannelProvider
} from './channel-binding.js';

/** The active tenant whose enabled enterprise login settings name this provider corp. */
export class SqlChannelEnterpriseTenantReader implements ChannelEnterpriseTenantReader {
  constructor(private readonly engine: StorageEngine) {}

  async tenantByEnabledProviderCorpId(
    provider: EnterpriseChannelProvider,
    corpId: string
  ): Promise<{ readonly id: string; readonly status: string } | null> {
    const row = (
      await this.engine.query(
        `SELECT t.id, t.status FROM identity_tenants t
          WHERE t.status = 'active'
            AND EXISTS (
              SELECT 1 FROM enterprise_auth_settings p
               WHERE p.tenant_id = t.id AND p.provider = ? AND p.corp_id = ? AND p.enabled
            )
          LIMIT 1`,
        [provider, corpId]
      )
    ).rows[0];
    return row ? { id: String(row['id']), status: String(row['status']) } : null;
  }
}
