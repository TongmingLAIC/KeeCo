import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { ExternalAppData } from '../apps/api/src/external-app-data.js';
import { openSqliteExternalAppDataStorage } from '../apps/api/src/external-app-data-storage.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

it('persists only sealed content and isolated keys across restart, then retains the revocation tombstone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-data-'));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  const masterKey = generateMasterKey();
  const binding = {
    installationId: newEntityId(),
    tenantId: newEntityId(),
    owner: { kind: 'local-owner' as const, id: newEntityId() },
    providerAppId: newEntityId(),
    externalAccountId: newEntityId()
  };
  const second = { ...binding, installationId: newEntityId() };
  const open = async () =>
    new ExternalAppData(
      await openSqliteCredentialStore(db, new SecretsBox({ masterKey })),
      await openSqliteExternalAppDataStorage(db),
      async () => {},
      async (_binding, _action, _scope, _reader, task) =>
        db.withCommitGuard([{ sql: 'SELECT 1', expectRows: 1 }], task)
    );
  try {
    let data = await open();
    await data.provision(binding);
    await data.provision(second);
    const secret = 'private-external-content-never-in-plaintext';
    await data.write(binding, '', 'document', new TextEncoder().encode(secret));
    await data.write(second, '', 'document', new Uint8Array([8, 9]));
    await db.close();
    db = await SqliteDatabase.open(path);
    data = await open();
    expect(new TextDecoder().decode((await data.read(binding, '', 'document'))!)).toBe(secret);
    expect((await readFile(path)).includes(Buffer.from(secret))).toBe(false);
    const keys = await db.query('SELECT sealed_payload FROM credential_records', []);
    expect(keys.rows).toHaveLength(2);
    expect(keys.rows[0]!.sealed_payload).not.toBe(keys.rows[1]!.sealed_payload);
    await data.destroy(binding);
    await db.close();
    db = await SqliteDatabase.open(path);
    data = await open();
    await expect(data.provision(binding)).rejects.toThrow('external_app_data_revoked');
    await expect(data.read(binding, '', 'document')).rejects.toThrow('external_app_data_revoked');
    expect(await data.read(second, '', 'document')).toEqual(new Uint8Array([8, 9]));
    expect(
      (await db.query('SELECT installation_id FROM plugin_resource_data_records', [])).rows
    ).toEqual([{ installation_id: second.installationId }]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('fences a queued SQLite write against permission revocation without publishing ciphertext', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-fence-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    await db.query('CREATE TABLE test_policy (allowed INTEGER NOT NULL)', []);
    await db.query('INSERT INTO test_policy VALUES(1)', []);
    const credentials = await openSqliteCredentialStore(
      db,
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const storage = await openSqliteExternalAppDataStorage(db);
    const binding = {
      installationId: newEntityId(),
      tenantId: newEntityId(),
      owner: { kind: 'local-owner' as const, id: newEntityId() },
      providerAppId: newEntityId(),
      externalAccountId: newEntityId()
    };
    let revoke!: () => void;
    // This revocation executes outside the data write's AsyncLocal commit guard.
    const signal = new Promise<void>((resolve) => {
      revoke = resolve;
    });
    const revoked = signal.then(() => db.query('UPDATE test_policy SET allowed=0', []));
    const delayed = {
      read: storage.read.bind(storage),
      clear: storage.clear.bind(storage),
      async write(...args: Parameters<typeof storage.write>) {
        revoke();
        await revoked;
        await storage.write(...args);
      }
    };
    const data = new ExternalAppData(
      credentials,
      delayed,
      async () => {},
      async (_binding, _action, _scope, _reader, task) =>
        db.withCommitGuard(
          [{ sql: 'SELECT 1 FROM test_policy WHERE allowed=1', expectRows: 1 }],
          task
        )
    );
    await data.provision(binding);
    await expect(data.write(binding, '', 'document', new Uint8Array([1]))).rejects.toThrow();
    expect((await db.query('SELECT * FROM plugin_resource_data_records', [])).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['provision', 'destroy'] as const)(
  'fences %s at the actual key commit after management authorization was revoked',
  async (action) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-external-key-fence-'));
    const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    try {
      await db.query('CREATE TABLE key_policy (allowed INTEGER NOT NULL)', []);
      await db.query('INSERT INTO key_policy VALUES(1)', []);
      const credentials = await openSqliteCredentialStore(
        db,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const storage = await openSqliteExternalAppDataStorage(db);
      const binding = {
        installationId: newEntityId(),
        tenantId: newEntityId(),
        owner: { kind: 'local-owner' as const, id: newEntityId() },
        providerAppId: newEntityId(),
        externalAccountId: newEntityId()
      };
      const data = new ExternalAppData(
        credentials,
        storage,
        async () => {},
        async (_b, _a, _s, _r, task) =>
          db.withCommitGuard(
            [{ sql: 'SELECT 1 FROM key_policy WHERE allowed=1', expectRows: 1 }],
            task
          )
      );
      if (action === 'destroy') {
        await data.provision(binding);
        await data.write(binding, '', 'original', new Uint8Array([7]));
      }
      const before = (await db.query('SELECT sealed_payload FROM credential_records', [])).rows;
      let revoke!: () => void;
      const request = new Promise<void>((resolve) => {
        revoke = resolve;
      });
      // Created outside the guard so this represents an independent authority change.
      const revoked = request.then(() => db.query('UPDATE key_policy SET allowed=0', []));
      const transact = credentials.transactRecord.bind(credentials);
      credentials.transactRecord = async (tenant, key, work) => {
        revoke();
        await revoked;
        return transact(tenant, key, work);
      };
      await expect(data[action](binding)).rejects.toThrow();
      expect((await db.query('SELECT sealed_payload FROM credential_records', [])).rows).toEqual(
        before
      );
      credentials.transactRecord = transact;
      await db.query('UPDATE key_policy SET allowed=1', []);
      if (action === 'destroy')
        expect(await data.read(binding, '', 'original')).toEqual(new Uint8Array([7]));
      await data[action](binding);
      if (action === 'destroy')
        await expect(data.read(binding, '', 'original')).rejects.toThrow(
          'external_app_data_revoked'
        );
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
