import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { SecretsBox } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBoxOutboundSealer } from '../apps/api/src/outbound-enrollment.js';
import { openMobileLocalIdentity } from '../apps/mobile/host/local-identity.js';
import { MobileSecretsOutboundSealer } from '../apps/mobile/host/trusted-account-connection-entries.js';
import { seedLegacyLocalAccount } from './helpers/local-owner.js';
import { mobileTestSecrets } from './helpers/mobile-secrets.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-custody-'));
  const db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
  const sealer = () =>
    new SecretsBoxOutboundSealer(new SecretsBox({ masterKey: randomBytes(32).toString('base64') }));
  const options = { deviceName: 'test', sessionTtlMs: 60_000, sealer: sealer() };
  const foreign = { ...options, sealer: sealer() };
  return {
    db,
    options,
    foreign,
    async close() {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
}

it.each(['peer', 'outbound', 'credential', 'speech', 'provider', 'provider-row'] as const)(
  'refuses a wrong master key before first adoption, then recovers using the original %s ciphertext',
  async (kind) => {
    const f = await fixture();
    try {
      const { db, options } = f;
      const accountId = await seedLegacyLocalAccount(db);
      const id = newEntityId();
      const secret = randomBytes(32).toString('base64url');
      const seal = (aad?: string) =>
        options.sealer.seal(secret, aad ? new TextEncoder().encode(aad) : undefined);
      switch (kind) {
        case 'peer':
          await db.query(
            'CREATE TABLE identity_peer_devices(id TEXT PRIMARY KEY, account_id TEXT, private_key_sealed TEXT NOT NULL)'
          );
          await db.query('INSERT INTO identity_peer_devices VALUES(?,?,?)', [
            id,
            accountId,
            await seal('identity-peer:' + id)
          ]);
          break;
        case 'outbound':
          await db.query(
            `INSERT INTO identity_outbound_target_credentials(target_scope,device_key,key_key_id,generation,base_url,target_tenant_id,learned_at,updated_at)
            VALUES(?,?,?,1,'https://example.test','remote','old','old')`,
            [
              id,
              await seal('identity_outbound_target_credentials:v1:' + id),
              await options.sealer.activeKeyId()
            ]
          );
          break;
        case 'credential':
          await db.query(
            'CREATE TABLE credential_records(tenant_id TEXT, scope TEXT, record_id TEXT, sealed_payload TEXT)'
          );
          await db.query("INSERT INTO credential_records VALUES(?,'model','provider',?)", [
            id,
            await seal(`credential-record\0${id}\0model/provider`)
          ]);
          break;
        case 'speech':
          await db.query(
            'CREATE TABLE asr_account_preferences(account_id TEXT, provider TEXT, sealed_config TEXT)'
          );
          await db.query("INSERT INTO asr_account_preferences VALUES(?,'provider',?)", [
            accountId,
            await seal(`asr-account-config\0${accountId}\0provider`)
          ]);
          break;
        case 'provider':
          await db.query(
            'CREATE TABLE model_catalog_entries(entity TEXT, deleted INTEGER, record TEXT)'
          );
          await db.query("INSERT INTO model_catalog_entries VALUES('provider',0,?)", [
            JSON.stringify({ credentialRef: await seal() })
          ]);
          break;
        case 'provider-row':
          await db.query(
            'CREATE TABLE model_providers(credential_ref TEXT NOT NULL, deleted INTEGER NOT NULL)'
          );
          await db.query('INSERT INTO model_providers VALUES(?,0)', [await seal()]);
          break;
      }
      const denied = await openSqliteLocalOwnerStore(db, f.foreign);
      await expect(denied.bootstrap({ ip: null, userAgent: null })).rejects.toThrow(
        'local_owner_legacy_key_unverified'
      );
      for (const table of [
        'host_owners',
        'host_device_keys',
        'host_owner_legacy_accounts',
        'host_access_sessions'
      ])
        expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
      expect((await db.query('SELECT account_id FROM identity_local_defaults')).rows).toEqual([
        { account_id: accountId }
      ]);
      const store = await openSqliteLocalOwnerStore(db, options);
      const owner = await store.ensure();
      if (kind === 'peer') expect(owner.deviceId).toBe(id);
      const login = await store.bootstrap({ ip: null, userAgent: null });
      await expect(denied.resolve(login.token)).rejects.toThrow();
      expect((await store.resolve(login.token))?.owner).toEqual(owner);
    } finally {
      await f.close();
    }
  }
);

it('opens historical mobile provider references through their original keychain facility', async () => {
  const f = await fixture();
  try {
    await seedLegacyLocalAccount(f.db);
    const source = mobileTestSecrets(f.db.path);
    const foreign = mobileTestSecrets(f.db.path + '-foreign');
    await f.db.query(
      'CREATE TABLE model_catalog_entries(entity TEXT, deleted INTEGER, record TEXT)'
    );
    await f.db.query("INSERT INTO model_catalog_entries VALUES('provider',0,?)", [
      JSON.stringify({ credentialRef: source.seal('historical-provider-key') })
    ]);
    const open = (secrets: typeof source) =>
      openMobileLocalIdentity(f.db, {
        ...f.options,
        sealer: new MobileSecretsOutboundSealer(secrets),
        openLegacyProviderSecret: secrets.open,
        rememberMeTtlMs: 60_000,
        crypto: {
          sha256Hex: (value) => createHash('sha256').update(value).digest('hex'),
          randomUrlSafeToken: () => randomBytes(32).toString('base64url')
        }
      });
    await expect(open(foreign)).rejects.toThrow('local_owner_legacy_key_unverified');
    expect((await f.db.query('SELECT * FROM host_owners')).rows).toEqual([]);
    const store = await open(source);
    expect((await store.ensure()).kind).toBe('local-owner');
  } finally {
    await f.close();
  }
});

it('rejects malformed generated and stored device keys even when their hashes match', async () => {
  const f = await fixture();
  try {
    const weak = 'A'.repeat(42) + 'B'; // 43 URL-safe characters with non-zero padding bits
    const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
    const store = await openSqliteLocalOwnerStore(f.db, {
      ...f.options,
      crypto: { sha256Hex, randomUrlSafeToken: () => weak }
    });
    await expect(store.ensure()).rejects.toThrow('local_owner_device_key_invalid');
    expect((await f.db.query('SELECT * FROM host_owners')).rows).toEqual([]);
    const valid = await openSqliteLocalOwnerStore(f.db, f.options);
    const { owner, token } = await valid.bootstrap({ ip: null, userAgent: null });
    const original = (await f.db.query('SELECT key_hash,sealed_key FROM host_device_keys'))
      .rows[0]!;
    const sealed = await f.options.sealer.seal(weak, new TextEncoder().encode(owner.deviceId));
    await f.db.query('UPDATE host_device_keys SET key_hash=?,sealed_key=?', [
      sha256Hex(weak),
      sealed
    ]);
    await expect(valid.resolve(token)).rejects.toThrow('local_owner_device_key_invalid');
    expect((await f.db.query('SELECT sealed_key FROM host_device_keys')).rows).toEqual([
      { sealed_key: sealed }
    ]);
    await f.db.query('UPDATE host_device_keys SET key_hash=?,sealed_key=?', [
      String(original.key_hash),
      String(original.sealed_key)
    ]);
    expect((await valid.resolve(token))?.owner).toEqual(owner);
  } finally {
    await f.close();
  }
});

async function legacyChain(db: SqliteDatabase, depth: number) {
  const first = await seedLegacyLocalAccount(db);
  const ids = [first];
  const mergedAt = '2026-01-01T00:00:00.000Z';
  for (let index = 0; index < depth; index++) {
    const prior = newEntityId();
    await db.query(
      "INSERT INTO identity_accounts(id,owner_user_id,status,created_at) SELECT ?,owner_user_id,'merged',? FROM identity_accounts WHERE id=?",
      [prior, mergedAt, first]
    );
    await db.query('INSERT INTO identity_account_id_history VALUES(?,?,?,?)', [
      prior,
      ids.at(-1)!,
      newEntityId(),
      mergedAt
    ]);
    ids.push(prior);
  }
  return ids;
}

it('adopts the original device and all retained accounts beyond the sixteenth historical merge', async () => {
  const f = await fixture();
  try {
    const ids = await legacyChain(f.db, 18);
    const deviceId = newEntityId();
    await f.db.query(
      'CREATE TABLE identity_peer_devices(id TEXT PRIMARY KEY,account_id TEXT, private_key_sealed TEXT)'
    );
    await f.db.query('INSERT INTO identity_peer_devices VALUES(?,?,?)', [
      deviceId,
      ids.at(-1)!,
      await f.options.sealer.seal('peer key', new TextEncoder().encode('identity-peer:' + deviceId))
    ]);
    const owner = await (await openSqliteLocalOwnerStore(f.db, f.options)).ensure();
    expect(owner.deviceId).toBe(deviceId);
    const aliases = await f.db.query(
      'SELECT account_id FROM host_owner_legacy_accounts WHERE owner_id=?',
      [owner.ownerId]
    );
    expect(aliases.rows.map((row) => row.account_id).sort()).toEqual(ids.sort());
  } finally {
    await f.close();
  }
});

it.each(['cycle', 'over-limit'] as const)(
  'rejects %s history without writing an owner or partial aliases',
  async (kind) => {
    const f = await fixture();
    try {
      const ids = await legacyChain(f.db, kind === 'cycle' ? 3 : 65);
      if (kind === 'cycle')
        await f.db.query('INSERT INTO identity_account_id_history VALUES(?,?,?,?)', [
          ids[0]!,
          ids.at(-1)!,
          newEntityId(),
          '2026-02-01'
        ]);
      const store = await openSqliteLocalOwnerStore(f.db, f.options);
      await expect(store.ensure()).rejects.toThrow('local_owner_legacy_history_invalid');
      expect((await f.db.query('SELECT * FROM host_owners')).rows).toEqual([]);
      expect((await f.db.query('SELECT * FROM host_owner_legacy_accounts')).rows).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it('repairs an authenticated truncated mapping without adding newer merges or overwriting a device', async () => {
  const f = await fixture();
  try {
    const ids = await legacyChain(f.db, 18);
    const past = ids.at(-1)!;
    const store = await openSqliteLocalOwnerStore(f.db, f.options);
    const owner = await store.ensure();
    await f.db.query('DELETE FROM host_owner_legacy_accounts WHERE account_id=?', [past]);
    const later = newEntityId();
    await f.db.query(
      "INSERT INTO identity_accounts(id,status,created_at) VALUES(?,'active','2999-01-01')",
      [later]
    );
    await f.db.query('INSERT INTO identity_account_id_history VALUES(?,?,?,?)', [
      later,
      ids[0]!,
      newEntityId(),
      '2999-01-01'
    ]);
    const returned = await openSqliteLocalOwnerStore(f.db, f.options);
    const foreign = await openSqliteLocalOwnerStore(f.db, f.foreign);
    await expect(foreign.ensure()).rejects.toThrow();
    expect(
      (await f.db.query('SELECT 1 FROM host_owner_legacy_accounts WHERE account_id=?', [past])).rows
    ).toEqual([]);
    await f.db.query(
      'CREATE TABLE identity_peer_devices(id TEXT PRIMARY KEY,account_id TEXT,private_key_sealed TEXT)'
    );
    await f.db.query('INSERT INTO identity_peer_devices VALUES(?,?,?)', [
      newEntityId(),
      past,
      'historical'
    ]);
    await expect(returned.ensure()).rejects.toThrow('local_owner_device_identity_ambiguous');
    expect(
      (await f.db.query('SELECT 1 FROM host_owner_legacy_accounts WHERE account_id=?', [past])).rows
    ).toEqual([]);
    expect(await returned.current()).toEqual(owner);
    await f.db.query('DELETE FROM identity_peer_devices');
    expect(await returned.ensure()).toEqual(owner);
    const aliases = await f.db.query(
      'SELECT account_id FROM host_owner_legacy_accounts WHERE owner_id=?',
      [owner.ownerId]
    );
    expect(aliases.rows.map((row) => row.account_id).sort()).toEqual([...ids].sort());
  } finally {
    await f.close();
  }
});

it('reads past damaged rows and recognizes the original credential under a retired key', async () => {
  const f = await fixture();
  try {
    await seedLegacyLocalAccount(f.db);
    const previousMasterKey = randomBytes(32).toString('base64');
    const previous = new SecretsBox({ masterKey: previousMasterKey });
    const current = new SecretsBox({
      masterKey: randomBytes(32).toString('base64'),
      previousMasterKeys: [previousMasterKey]
    });
    await f.db.query(
      'CREATE TABLE credential_records(tenant_id TEXT,scope TEXT,record_id TEXT,sealed_payload TEXT)'
    );
    for (let i = 0; i < 32; i++)
      await f.db.query("INSERT INTO credential_records VALUES('old','service',?,'damaged')", [
        String(i)
      ]);
    const original = previous.encrypt(
      'original secret',
      new TextEncoder().encode('credential-record\0old\0service/retained')
    );
    await f.db.query("INSERT INTO credential_records VALUES('old','service','retained',?)", [
      original
    ]);
    const store = await openSqliteLocalOwnerStore(f.db, {
      ...f.options,
      sealer: new SecretsBoxOutboundSealer(current)
    });
    await store.ensure();
    expect(
      (await f.db.query("SELECT sealed_payload FROM credential_records WHERE record_id='retained'"))
        .rows
    ).toEqual([{ sealed_payload: original }]);
  } finally {
    await f.close();
  }
});
