import { messagingIdentityPolicy as identityPolicy } from '@keeco/plugins/composition/messaging-applications';
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import { openMigratedTestPool, testDatabaseConfigPath } from './helpers/bounded-test-database.js';
import {
  SqlIdentityStore,
  SqlChannelEnterpriseTenantReader,
  SqlExternalIdentityBindingRepository,
  resolveChannelActor,
  CHANNEL_IDENTITY_UNBOUND
} from '@keeco/identity';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const describePg = existsSync(testDatabaseConfigPath) ? describe : describe.skip;

describePg('channel enterprise tenant mapping (PostgreSQL)', () => {
  it('resolves the enabled-provider corp to the active tenant through the binding', async () => {
    const fileConfig = await loadConfig(testDatabaseConfigPath);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const reader = new SqlChannelEnterpriseTenantReader(postgresEngine(pool, { detached: true }));
    const bindings = new SqlExternalIdentityBindingRepository(
      postgresEngine(pool, { detached: true })
    );

    // Seed: an enterprise tenant with an enabled feishu corp mapping, an
    // active member, and the durable channel binding in that tenant.
    await pool.query(
      `INSERT INTO identity_tenants (id, name, status)
       VALUES ('b44-tenant', 'Batch 44 Enterprise', 'active')
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`
    );
    await pool.query(
      `INSERT INTO enterprise_auth_settings (tenant_id, provider, enabled, corp_id, client_id)
       VALUES ('b44-tenant', 'feishu', true, 'corp_b44', 'cli_b44')
       ON CONFLICT (tenant_id, provider) DO UPDATE SET enabled = EXCLUDED.enabled, corp_id = EXCLUDED.corp_id`
    );
    await store.createUser({
      id: 'b44-user-1',
      email: 'channel-enterprise@example.com',
      displayName: 'Enterprise Member',
      tenantId: 'b44-tenant',
      passwordHash: 'pbkdf2$sha256$1$61$ab$cd',
      roles: []
    });
    await bindings.bind({
      tenantId: 'b44-tenant',
      userId: 'b44-user-1',
      provider: 'feishu',
      openId: 'feishu-b44-open',
      displayNameSnapshot: 'enterprise member',
      boundAt: new Date()
    });

    // The reader itself: enabled corp → active tenant.
    await expect(reader.tenantByEnabledProviderCorpId('feishu', 'corp_b44')).resolves.toEqual({
      id: 'b44-tenant',
      status: 'active'
    });
    await expect(
      reader.tenantByEnabledProviderCorpId('feishu', 'corp_unknown')
    ).resolves.toBeNull();
    await expect(reader.tenantByEnabledProviderCorpId('dingtalk', 'corp_b44')).resolves.toBeNull();

    // Disabled setting stops resolving (legacy enabled=true predicate).
    await pool.query(
      `UPDATE enterprise_auth_settings SET enabled = false WHERE tenant_id = 'b44-tenant' AND provider = 'feishu'`
    );
    await expect(reader.tenantByEnabledProviderCorpId('feishu', 'corp_b44')).resolves.toBeNull();
    await pool.query(
      `UPDATE enterprise_auth_settings SET enabled = true WHERE tenant_id = 'b44-tenant' AND provider = 'feishu'`
    );

    // The full enterprise ResolveActor branch through the real reader.
    const users = {
      credentialById: async (tenantId: string, userId: string) => {
        const result = await pool.query(
          `SELECT id, tenant_id, status FROM identity_users WHERE id = $1 AND tenant_id = $2`,
          [userId, tenantId]
        );
        const row = result.rows[0];
        return row === undefined
          ? null
          : {
              userId: String(row['id']),
              tenantId: String(row['tenant_id']),
              status: String(row['status'])
            };
      }
    };
    const access = {
      identityPolicy,
      bindings,
      users,
      tenants: {
        getById: async (tenantId: string) => {
          const result = await pool.query(`SELECT id, status FROM identity_tenants WHERE id = $1`, [
            tenantId
          ]);
          const row = result.rows[0];
          return row === undefined
            ? null
            : { id: String(row['id']), status: String(row['status']) };
        }
      },
      enterprise: reader
    };
    const resolveFeishu = (client = 'cli_b44', openId = 'feishu-b44-open', corp = 'corp_b44') =>
      resolveChannelActor(access, 'feishu', corp, openId, client);
    await expect(resolveFeishu()).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
    await pool.query(
      `INSERT INTO identity_account_external_identities
         (id,account_id,provider,client_id,open_id,external_org_id)
       SELECT $1,account_id,'feishu','cli_b44','feishu-b44-open','corp_b44'
         FROM identity_account_memberships WHERE user_id='b44-user-1'`,
      [newEntityId()]
    );
    const member = { tenantId: 'b44-tenant', userId: 'b44-user-1' };
    await expect(resolveFeishu()).resolves.toEqual(member);
    await expect(resolveFeishu('cli_other')).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
    await expect(resolveFeishu('cli_b44', 'unknown')).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
    await expect(resolveFeishu('cli_b44', 'feishu-b44-open', 'corp_other')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
    for (const disable of [
      "UPDATE identity_accounts SET status='disabled' WHERE owner_user_id='b44-user-1'",
      "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id='b44-user-1'",
      "UPDATE identity_users SET status='suspended' WHERE id='b44-user-1'",
      "UPDATE identity_tenants SET status='suspended' WHERE id='b44-tenant'",
      "UPDATE enterprise_auth_settings SET enabled=false WHERE tenant_id='b44-tenant'",
      "UPDATE identity_external_identities SET external_org_id='other' WHERE identity_user_id='b44-user-1'"
    ]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(disable);
        const tx = new SqlChannelEnterpriseTenantReader(postgresTransactionEngine(client));
        expect(
          await tx.clientMember('feishu', 'corp_b44', 'cli_b44', 'feishu-b44-open'),
          disable
        ).toBeNull();
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    await expect(resolveFeishu()).resolves.toEqual(member);

    // Binding in a different tenant than the corp mapping: rejected.
    await store.createUser({
      id: 'b44-user-2',
      email: 'channel-enterprise-2@example.com',
      displayName: 'Other Tenant Member',
      tenantId: 'local',
      passwordHash: 'pbkdf2$sha256$1$61$ab$cd',
      roles: []
    });
    await bindings.bind({
      tenantId: 'local',
      userId: 'b44-user-2',
      provider: 'feishu',
      openId: 'feishu-b44-open',
      displayNameSnapshot: 'other tenant member',
      boundAt: new Date()
    });
    await expect(resolveFeishu()).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);

    // A channel-only provider never touches the enterprise mapping.
    await expect(resolveChannelActor(access, 'telegram', '', 'feishu-b44-open')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
  });
});
