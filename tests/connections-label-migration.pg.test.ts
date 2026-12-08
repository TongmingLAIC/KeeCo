import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresIsolatedEngine } from '@keeco/storage';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const path = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(path) ? it : it.skip;

test('0354 backfills only bound public account/archive labels and preserves credentials and identities', async () => {
  const config = await loadConfig(path);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `connection_labels_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    await migrate(pool, resolve('migrations'), schema, { throughVersion: '0353' });
    const store = new SqlConnectionCoreStore(postgresIsolatedEngine(pool));
    const app = await store.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'isolated-app',
      tenantId: null,
      redirectUris: []
    });
    const account = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: app.appId,
      subject: 'isolated-subject',
      tenantKey: null,
      label: 'Public account'
    });
    const ids = Array.from({ length: 4 }, () => newEntityId());
    for (const [index, id] of ids.entries()) {
      await pool.query(
        `INSERT INTO connections
        (id,tenant_id,user_id,provider_id,provider_app_id,external_account_id,auth_method,status,credential_revision,created_at,updated_at)
        VALUES ($1,'tenant','user',$2,$3,$4,'device-code','reauth_required',1,now(),now())`,
        [id, index === 2 ? 'other-provider' : 'github', app.appId, index === 3 ? null : account.id]
      );
    }
    await pool.query(
      `INSERT INTO connection_legacy_migrations
      (connection_id,migration_id,tenant_id,user_id,provider_id,owner_kind,owner_id,source_format,source_sealed_payload,source_updated_at,source_created_at,source_status,source_credential_revision,account_label,mapped_operations,created_at)
      VALUES ($1,$2,'tenant','user','github','account',$3,'sealed-connection-v1','archived-opaque',now(),now(),'active',1,'Original service','[]',now())`,
      [ids[0], newEntityId(), newEntityId()]
    );
    const credentials = new SqlCredentialStore(
      postgresIsolatedEngine(pool),
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const key = credentialKey('connection', ids[0]!);
    await credentials.modifyRecord('tenant', key, () => ({ token: 'not-label-metadata' }));
    const before = await credentials.describeRecord('tenant', key);
    await migrate(pool, resolve('migrations'), schema);
    expect((await store.connectionOf(ids[0]!))?.displayLabel).toBe('Original service');
    expect((await store.connectionOf(ids[1]!))?.displayLabel).toBe('Public account');
    expect((await store.connectionOf(ids[2]!))?.displayLabel).toBeUndefined();
    expect((await store.connectionOf(ids[3]!))?.displayLabel).toBeUndefined();
    expect(await credentials.describeRecord('tenant', key)).toEqual(before);
    expect(await credentials.readRecord('tenant', key)).toEqual({ token: 'not-label-metadata' });
    expect(
      (await pool.query('SELECT id FROM connections ORDER BY id')).rows.map(
        (row: { id: string }) => row.id
      )
    ).toEqual([...ids].sort());
    await migrate(pool, resolve('migrations'), schema);
    expect((await store.connectionOf(ids[0]!))?.displayLabel).toBe('Original service');
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
