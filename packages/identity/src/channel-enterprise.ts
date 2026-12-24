import type { StorageEngine } from '@keeco/storage/driver';
import type {
  ChannelEnterpriseTenantReader,
  EnterpriseChannelProvider
} from './channel-binding.js';

/** The active tenant whose enabled enterprise login settings name this provider corp. */
export class SqlChannelEnterpriseTenantReader implements ChannelEnterpriseTenantReader {
  constructor(private readonly engine: StorageEngine) {}

  async clientMember(provider: string, corpId: string, clientId: string, openId: string) {
    const row = await this.clientBinding(provider, corpId, clientId, openId, false);
    return row ? { tenantId: String(row.tenant_id), userId: String(row.user_id) } : null;
  }

  /** A private resource grant must not survive leaving and rejoining the
   * enterprise or linking the same open_id to a different account. */
  async lockClientMember(provider: string, corpId: string, clientId: string, openId: string) {
    const row = await this.clientBinding(provider, corpId, clientId, openId, true);
    return row
      ? {
          tenantId: String(row.tenant_id),
          userId: String(row.user_id),
          accountId: String(row.account_id),
          linkedAt: String(row.linked_at),
          externalIdentityId: String(row.external_id)
        }
      : null;
  }

  private async clientBinding(
    provider: string,
    corpId: string,
    clientId: string,
    openId: string,
    lock: boolean
  ) {
    // Only the OAuth binding proves which app issued the open_id. A conflicting
    // historical member binding must be reconciled before either account can act.
    const { rows } = await this.engine.query(
      `SELECT m.tenant_id, m.user_id
         ${lock ? ',m.account_id,CAST(m.linked_at AS TEXT) AS linked_at,e.id AS external_id' : ''}
         FROM identity_account_external_identities e
         JOIN identity_accounts a ON a.id=e.account_id AND a.status='active' AND a.authentication_mode='account'
         JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
         JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
         JOIN identity_tenants t ON t.id=m.tenant_id AND t.kind='organization' AND t.status='active'
         JOIN enterprise_auth_settings p ON p.tenant_id=t.id AND p.provider=e.provider
           AND p.enabled AND p.corp_id=e.external_org_id
        WHERE e.provider=? AND e.client_id=? AND e.open_id=? AND e.external_org_id=?
          AND NOT EXISTS (
            SELECT 1 FROM identity_external_identities old
             WHERE old.provider=e.provider AND old.open_id=e.open_id
               AND (old.identity_user_id<>m.user_id OR (old.external_org_id<>'' AND old.external_org_id<>e.external_org_id))
          )
        LIMIT 2 ${lock ? 'FOR SHARE OF e,a,m,u,t,p' : ''}`,
      [provider, clientId, openId, corpId]
    );
    return rows.length === 1 ? rows[0] : undefined;
  }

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
