import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteEnterpriseAuthStore } from '../apps/api/src/storage/enterprise-auth-store.js';

it('keeps settings stored as records and applies the blank-field rules to later writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-enterprise-auth-'));
  const db = await SqliteDatabase.open(join(root, 'owner.db'));
  try {
    await db.migrate('test-tenants', 1, [
      { sql: 'CREATE TABLE identity_tenants(id TEXT PRIMARY KEY)' },
      { sql: "INSERT INTO identity_tenants VALUES('tenant')" }
    ]);
    await db.migrate('enterprise-auth-settings', 1, [
      {
        sql: `CREATE TABLE enterprise_auth_settings(tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),provider TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),PRIMARY KEY(tenant_id,provider))`
      }
    ]);
    const stored = {
      tenant_id: 'tenant',
      provider: 'feishu',
      enabled: true,
      corp_id: 'corp',
      client_id: 'client',
      client_secret_sealed: 'sealed',
      redirect_uri: '',
      scope: '',
      auth_url: '',
      token_url: '',
      user_info_url: '',
      extra_config: { region: 'cn' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z'
    };
    await db.query('INSERT INTO enterprise_auth_settings VALUES(?,?,?)', [
      'tenant',
      'feishu',
      JSON.stringify(stored)
    ]);
    const store = await openSqliteEnterpriseAuthStore(db);
    expect(await store.list('tenant')).toEqual([stored]);

    await store.put(['tenant', 'feishu', false, '', 'next', null, '', 'openid', '', '', '', null]);
    expect(await store.get('tenant', 'feishu')).toMatchObject({
      enabled: false,
      corp_id: 'corp',
      client_id: 'next',
      client_secret_sealed: 'sealed',
      scope: 'openid',
      extra_config: { region: 'cn' },
      created_at: stored.created_at
    });
    await store.put(['tenant', 'oidc', true, '', '', null, '', '', '', '', '', '{"a":1}']);
    await store.disable('tenant', 'oidc');
    expect(await store.get('tenant', 'oidc')).toMatchObject({
      enabled: false,
      client_secret_sealed: null,
      extra_config: { a: 1 }
    });
    expect(await store.get('other', 'oidc')).toBeUndefined();
    expect(await (await openSqliteEnterpriseAuthStore(db)).list('tenant')).toHaveLength(2);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
