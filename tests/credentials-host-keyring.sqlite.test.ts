import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsAccess, SecretsBox, generateMasterKey, type MasterKeyState } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-credential-keyring-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  const keys = [generateMasterKey(), generateMasterKey()];
  const slots = keys.map((key) => ({
    keyId: new SecretsBox({ masterKey: key }).keyIds[0]!,
    key: Buffer.from(key, 'base64')
  }));
  let current = 0,
    state: MasterKeyState = 'available';
  const secrets = new SecretsAccess({
    state: async () => state,
    current: async () => slots[current]!,
    historical: async (id) => slots.find((slot) => slot.keyId === id) ?? null,
    retiredKeyIds: async () => slots.slice(0, current).map((slot) => slot.keyId)
  });
  const credentials = await openSqliteCredentialStore(db, () => secrets.box());
  const tenant = newEntityId(),
    key = credentialKey('provider-app', newEntityId());
  return {
    db,
    credentials,
    tenant,
    key,
    keys,
    lock() {
      state = 'locked';
    },
    unlock() {
      state = 'available';
    },
    rotate() {
      current = 1;
    },
    async close() {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
}

it('uses the trusted host keyring on every secret read and rejects a locked host without deleting ciphertext', async () => {
  const w = await fixture();
  try {
    await w.credentials.modifyRecord(w.tenant, w.key, () => ({ clientSecret: 'isolated-secret' }));
    const before = (await w.db.query('SELECT sealed_payload FROM credential_records')).rows;
    w.lock();
    await expect(w.credentials.readRecord(w.tenant, w.key)).rejects.toThrow();
    await expect(w.credentials.readSole(w.key)).rejects.toThrow();
    await expect(
      w.credentials.prepareRecord(w.tenant, w.key, { clientSecret: 'new' })
    ).rejects.toThrow();
    await expect(
      w.credentials.modifyRecord(w.tenant, w.key, () => ({ clientSecret: 'new' }))
    ).rejects.toThrow();
    expect((await w.db.query('SELECT sealed_payload FROM credential_records')).rows).toEqual(
      before
    );
    w.unlock();
    expect(await w.credentials.readRecord(w.tenant, w.key)).toEqual({
      clientSecret: 'isolated-secret'
    });
  } finally {
    await w.close();
  }
});

it.each([false, true])(
  'rechecks the host after an awaited mutation (unchanged=%s)',
  async (unchanged) => {
    const w = await fixture();
    try {
      await w.credentials.modifyRecord(w.tenant, w.key, () => ({ clientSecret: 'original' }));
      await expect(
        w.credentials.modifyRecord(w.tenant, w.key, async () => {
          await Promise.resolve();
          w.lock();
          return unchanged ? undefined : { clientSecret: 'changed' };
        })
      ).rejects.toThrow();
      w.unlock();
      expect(await w.credentials.readRecord(w.tenant, w.key)).toEqual({ clientSecret: 'original' });
    } finally {
      await w.close();
    }
  }
);

it('writes with the rotated host key while keeping historical rows readable without rewriting their identity', async () => {
  const w = await fixture();
  try {
    await w.credentials.modifyRecord(w.tenant, w.key, () => ({ token: 'before' }));
    const before = (await w.db.query('SELECT sealed_payload FROM credential_records')).rows;
    w.rotate();
    expect(await w.credentials.readRecord(w.tenant, w.key)).toEqual({ token: 'before' });
    expect((await w.db.query('SELECT sealed_payload FROM credential_records')).rows).toEqual(
      before
    );
    const prepared = await w.credentials.prepareRecord(w.tenant, w.key, { token: 'after' });
    const aad = Buffer.from(`credential-record\0${w.tenant}\0${w.key}`);
    expect(
      JSON.parse(new SecretsBox({ masterKey: w.keys[1]! }).decrypt(prepared.sealedPayload, aad))
    ).toEqual({ token: 'after' });
    expect(() =>
      new SecretsBox({ masterKey: w.keys[0]! }).decrypt(prepared.sealedPayload, aad)
    ).toThrow();
    await w.credentials.modifyRecord(w.tenant, w.key, () => ({ token: 'after' }));
    expect(await w.credentials.readSole(w.key)).toEqual({
      tenantId: w.tenant,
      payload: { token: 'after' }
    });
  } finally {
    await w.close();
  }
});
