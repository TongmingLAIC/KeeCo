import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ExternalAppData } from '../apps/api/src/external-app-data.js';
import {
  SqlExternalAppDataStorage,
  EXTERNAL_APP_DATA_TABLE_SQL
} from '../apps/api/src/external-app-data-storage.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const path = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(path) ? it : it.skip;
test('commits on a single PG connection and rolls back ciphertext when authority changes before commit', async () => {
  const config = await loadConfig(path);
  if (!config.database) throw new Error('isolated database required');
  const schema = `external_data_${randomBytes(6).toString('hex')}`;
  const pool = createPool(
    { ...boundedTestDatabase(config.database, schema), maxConnections: 1 },
    () => {}
  );
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE credential_records (
      tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
      sealed_payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY(tenant_id,scope,record_id))`);
    await pool.query(EXTERNAL_APP_DATA_TABLE_SQL);
    const credentials = new SqlCredentialStore(
      postgresIsolatedEngine(pool),
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const storage = new SqlExternalAppDataStorage(postgresIsolatedEngine(pool));
    let permitted = true,
      revokeAfterWrite = false,
      revokeAfterReplace = false;
    const data = new ExternalAppData(
      credentials,
      {
        read: storage.read.bind(storage),
        clear: storage.clear.bind(storage),
        scan: storage.scan.bind(storage),
        async replace(...args) {
          await storage.replace(...args);
          if (revokeAfterReplace) permitted = false;
        },
        async write(...args) {
          await storage.write(...args);
          if (revokeAfterWrite) permitted = false;
        }
      },
      async (_binding, _action, _scope, reader) => {
        await (reader ?? pool).query('SELECT 1', []);
        if (!permitted) throw new Error('authority revoked');
      },
      async (_binding, _action, _scope, reader, task) => {
        if (!reader && !['rotate', 'provision', 'destroy'].includes(_action))
          throw new Error('transaction reader required');
        return task();
      }
    );
    const binding = {
      installationId: newEntityId(),
      tenantId: newEntityId(),
      owner: { kind: 'account' as const, id: newEntityId() },
      providerAppId: newEntityId(),
      externalAccountId: newEntityId()
    };
    await data.provision(binding);
    await data.write(binding, '', 'doc', new Uint8Array([4]));
    expect(await data.read(binding, '', 'doc')).toEqual(new Uint8Array([4]));
    revokeAfterWrite = true;
    await expect(data.write(binding, '', 'doc', new Uint8Array([9]))).rejects.toThrow(
      'authority revoked'
    );
    permitted = true;
    revokeAfterWrite = false;
    expect(await data.read(binding, '', 'doc')).toEqual(new Uint8Array([4]));
    const beforeRotation = await storage.read(binding.installationId, '', 'doc');
    revokeAfterReplace = true;
    await expect(data.rotate(binding)).rejects.toThrow('authority revoked');
    permitted = true;
    revokeAfterReplace = false;
    expect(await storage.read(binding.installationId, '', 'doc')).toBe(beforeRotation);
    expect(
      await credentials.readRecord(
        binding.tenantId,
        credentialKey('external-app-data-key', binding.installationId)
      )
    ).toHaveProperty('rotation');
    for (let i = 0; i < 20; i++) await data.write(binding, '', `page-${i}`, new Uint8Array([i]));
    expect(await data.rotate(binding)).toEqual({ complete: true, reencrypted: 1 });
    for (let i = 0; i < 20; i++)
      expect(await data.read(binding, '', `page-${i}`)).toEqual(new Uint8Array([i]));
    expect(await data.read(binding, '', 'doc')).toEqual(new Uint8Array([4]));
    await data.destroy(binding);
    expect((await pool.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
    await expect(data.provision(binding)).rejects.toThrow('external_app_data_revoked');
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 20_000);

test.each(['provision', 'destroy'] as const)(
  'rolls back %s keys on the transaction that holds the authority and permits an authorized retry',
  async (action) => {
    const config = await loadConfig(path);
    if (!config.database) throw new Error('isolated database required');
    const schema = `external_key_${randomBytes(6).toString('hex')}`;
    const pool = createPool(
      { ...boundedTestDatabase(config.database, schema), maxConnections: 1 },
      () => {}
    );
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(`CREATE TABLE credential_records (
        tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
        sealed_payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY(tenant_id,scope,record_id))`);
      await pool.query(EXTERNAL_APP_DATA_TABLE_SQL);
      await pool.query('CREATE TABLE key_policy (allowed INTEGER NOT NULL)');
      await pool.query('INSERT INTO key_policy VALUES (1)');
      const credentials = new SqlCredentialStore(
        postgresIsolatedEngine(pool),
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const storage = new SqlExternalAppDataStorage(postgresIsolatedEngine(pool));
      const binding = {
        installationId: newEntityId(),
        tenantId: newEntityId(),
        owner: { kind: 'account' as const, id: newEntityId() },
        providerAppId: newEntityId(),
        externalAccountId: newEntityId()
      };
      let revokeBeforeCommit = false;
      const guarded: string[] = [];
      const authorized: string[] = [];
      const data = new ExternalAppData(
        credentials,
        storage,
        async (_binding, currentAction, _scope, reader) => {
          if (currentAction === action) {
            if (!reader) throw new Error('key authority must use credential transaction reader');
            authorized.push(currentAction);
          }
          const policy = await (reader ?? pool).query('SELECT allowed FROM key_policy', []);
          if (policy.rows[0]?.['allowed'] !== 1) throw new Error('authority revoked');
        },
        async (_binding, currentAction, _scope, reader, task) => {
          if (!reader) {
            if (!['rotate', 'provision', 'destroy'].includes(currentAction))
              throw new Error('transaction reader required');
            if (currentAction === action) guarded.push('outer');
            return task();
          }
          if (currentAction === action) guarded.push('inner');
          // A second pool borrow deadlocks with maxConnections:1.
          const before = await reader.query('SELECT allowed FROM key_policy FOR UPDATE', []);
          if (before.rows[0]?.['allowed'] !== 1) throw new Error('authority revoked');
          const result = await task();
          if (revokeBeforeCommit && currentAction === action)
            await reader.query('UPDATE key_policy SET allowed=0', []);
          const after = await reader.query('SELECT allowed FROM key_policy', []);
          if (after.rows[0]?.['allowed'] !== 1) throw new Error('authority revoked');
          return result;
        }
      );
      if (action === 'destroy') {
        await data.provision(binding);
        await data.write(binding, '', 'original', new Uint8Array([7]));
      }
      const before = (await pool.query('SELECT sealed_payload FROM credential_records')).rows;
      const beforeContent = (await pool.query('SELECT * FROM plugin_resource_data_records')).rows;
      guarded.length = 0;
      authorized.length = 0;
      revokeBeforeCommit = true;
      await expect(data[action](binding)).rejects.toThrow('authority revoked');
      expect(guarded).toEqual(['outer', 'inner']);
      expect(authorized).toEqual([action, action]);
      expect((await pool.query('SELECT sealed_payload FROM credential_records')).rows).toEqual(
        before
      );
      expect((await pool.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual(
        beforeContent
      );
      // The policy mutation was on the same transaction and rolls back too.
      expect((await pool.query('SELECT allowed FROM key_policy')).rows).toEqual([{ allowed: 1 }]);
      revokeBeforeCommit = false;
      if (action === 'destroy')
        expect(await data.read(binding, '', 'original')).toEqual(new Uint8Array([7]));
      await data[action](binding);
      if (action === 'destroy') {
        await expect(data.read(binding, '', 'original')).rejects.toThrow(
          'external_app_data_revoked'
        );
        expect((await pool.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
      } else {
        await data.write(binding, '', 'recovered', new Uint8Array([8]));
        expect(await data.read(binding, '', 'recovered')).toEqual(new Uint8Array([8]));
      }
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  20_000
);
