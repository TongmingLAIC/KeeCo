import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { credentialKey } from '@keeco/credentials';
import { ConnectionsService, createInMemoryTestConnector } from '@keeco/connections';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

describe('local connections use the host encrypted credential store', () => {
  it('persists across restart, serializes refresh, binds ciphertext to its row and preserves revocation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-connections-sqlite-'));
    const filename = join(directory, 'connections.sqlite3');
    let db: SqliteDatabase | undefined;
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const tenant = newEntityId(),
      accountId = newEntityId();
    const handle = createInMemoryTestConnector();
    try {
      db = await SqliteDatabase.open(filename);
      const store = await openSqliteCredentialStore(db, box);
      const service = new ConnectionsService({
        store,
        adapters: [handle.adapter],
        resolveAccountId: async () => accountId
      });
      const connection = await service.connect({
        tenantId: tenant,
        userId: accountId,
        connectorId: 'test-service',
        visibility: 'personal',
        authorizationMethod: 'oauth',
        account: {}
      });
      expect(connection.authorizationMethod).toBe('oauth');
      const sealed = (await db.query('SELECT sealed_payload FROM credential_records', [])).rows[0]![
        'sealed_payload'
      ];
      expect(String(sealed)).not.toContain('test-token');
      expect(String(sealed)).not.toContain(accountId);
      service.close();
      await db.close();
      db = await SqliteDatabase.open(filename);
      const reopened = await openSqliteCredentialStore(db, box);
      const first = new ConnectionsService({
        store: reopened,
        adapters: [handle.adapter],
        resolveAccountId: async () => accountId
      });
      const second = new ConnectionsService({
        store: await openSqliteCredentialStore(db, box),
        adapters: [handle.adapter],
        resolveAccountId: async () => accountId
      });
      expect(await first.list(tenant, accountId)).toEqual([connection]);
      const binding = {
        connectionId: connection.connectionId,
        connectorId: 'test-service',
        operations: ['echo']
      };
      handle.controller.rotateTokens();
      await Promise.all(
        [first, second].map((service) =>
          service.invoke(tenant, accountId, binding, 'echo', { message: 'hello' })
        )
      );
      expect(handle.controller.refreshCount()).toBe(1);
      await first.disconnect(tenant, accountId, connection.connectionId);
      await expect(second.invoke(tenant, accountId, binding, 'echo', {})).rejects.toMatchObject({
        code: 'connector_revoked'
      });
      const transplanted = newEntityId();
      const stamp = new Date().toISOString();
      await db.transaction([
        {
          sql: 'INSERT INTO credential_records (tenant_id, scope, record_id, sealed_payload, created_at, updated_at) VALUES (?,?,?,?,?,?)',
          params: [tenant, 'connection', transplanted, String(sealed), stamp, stamp]
        }
      ]);
      await expect(
        reopened.readRecord(tenant, credentialKey('connection', transplanted))
      ).rejects.toMatchObject({ code: 'credential_unreadable' });
      first.close();
      second.close();
    } finally {
      await db?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps records sealed before the created_at column across repeated opens', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-credentials-legacy-'));
    const db = await SqliteDatabase.open(join(directory, 'credentials.sqlite3'));
    try {
      const box = new SecretsBox({ masterKey: generateMasterKey() });
      const tenant = newEntityId();
      const key = credentialKey('connection', newEntityId());
      // The first step as released hosts recorded it; another text fails its checksum.
      await db.migrate('credentials', 1, [
        {
          sql: `CREATE TABLE credential_records (
      tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
      sealed_payload TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, scope, record_id))`
        }
      ]);
      const sealed = box.encrypt(
        JSON.stringify({ token: 'legacy' }),
        Buffer.from(`credential-record\0${tenant}\0${key}`, 'utf8')
      );
      await db.query('INSERT INTO credential_records VALUES (?,?,?,?,?)', [
        tenant,
        'connection',
        key.slice('connection/'.length),
        sealed,
        '2026-01-02T03:04:05.000Z'
      ]);
      await openSqliteCredentialStore(db, box);
      const store = await openSqliteCredentialStore(db, box);
      expect(await store.readRecord(tenant, key)).toEqual({ token: 'legacy' });
      expect(
        (await db.query('SELECT created_at, updated_at FROM credential_records')).rows
      ).toEqual([
        { created_at: '2026-01-02T03:04:05.000Z', updated_at: '2026-01-02T03:04:05.000Z' }
      ]);
      await store.modifyRecord(tenant, key, () => ({ token: 'replaced' }));
      expect(await store.readRecord(tenant, key)).toEqual({ token: 'replaced' });
      expect((await db.query('SELECT created_at FROM credential_records')).rows).toEqual([
        { created_at: '2026-01-02T03:04:05.000Z' }
      ]);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a write over a record that was replaced while its callback ran', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-credentials-conflict-'));
    const db = await SqliteDatabase.open(join(directory, 'credentials.sqlite3'));
    try {
      const store = await openSqliteCredentialStore(
        db,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const tenant = newEntityId();
      const key = credentialKey('connection', newEntityId());
      for (const first of [undefined, { token: 'first' }]) {
        if (first) await store.modifyRecord(tenant, key, () => first);
        await expect(
          store.modifyRecord(tenant, key, async () => {
            await store.transactRecord(tenant, key, () => ({ token: 'winner' }));
            return { token: 'late' };
          })
        ).rejects.toMatchObject({ code: 'credential_conflict' });
        expect(await store.readRecord(tenant, key)).toEqual({ token: 'winner' });
        await store.deleteRecord(tenant, key);
      }
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
