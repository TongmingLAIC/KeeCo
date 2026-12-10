import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import {
  IdentityCryptoError,
  openSqliteDeviceAuthorizationStore,
  assertIdentityCryptoShape,
  hashSessionToken,
  identityCryptoConformanceChecks,
  nodeIdentityCrypto,
  setDefaultIdentityCrypto,
  type IdentityCryptoPort
} from '@keeco/identity';

/**
 * E 批/EC-07 M1 platform-isolation evidence for the identity domain: the
 * injectable hash/token capability, its Node reference (shape + conformance +
 * byte-equivalence with hashSessionToken), and behavioral proof that device
 * authorization lookups actually flow through the injected capability — the
 * same presented key resolves under a seeded fake-hash row and misses under
 * the real hash. Sources only, never executed during development.
 */

describe('data: identity crypto capability shape checks', () => {
  it('accepts the Node reference and rejects incomplete capabilities', () => {
    expect(() => assertIdentityCryptoShape(nodeIdentityCrypto)).not.toThrow();

    let caught: unknown;
    try {
      assertIdentityCryptoShape({});
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'identity_crypto_shape' });

    expect(() => assertIdentityCryptoShape({ sha256Hex: nodeIdentityCrypto.sha256Hex })).toThrow(
      /randomUrlSafeToken/
    );
  });
});

describe('data: identity crypto conformance (Node reference implementation)', () => {
  for (const check of identityCryptoConformanceChecks()) {
    it(`${check.group}: ${check.name}`, () => {
      check.run(nodeIdentityCrypto);
    });
  }
});

describe('data: identity crypto byte-equivalence with the desktop hash', () => {
  it('sha256Hex matches hashSessionToken for every sample kind', () => {
    for (const sample of ['', 'keeco', 'acs_live-session-token', '端云-device-key']) {
      expect(nodeIdentityCrypto.sha256Hex(sample)).toBe(hashSessionToken(sample));
    }
  });
});

describe('data: device authorization resolves through the injected capability', () => {
  const FIXED_HASH = 'f'.repeat(64);
  const fixedHashCrypto: IdentityCryptoPort = {
    sha256Hex: () => FIXED_HASH,
    randomUrlSafeToken: () => 'fixed-token-material-43-chars-aaaaaaaaaaaaa'
  };

  async function openTempOwner(): Promise<{ db: SqliteDatabase; cleanup: () => Promise<void> }> {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-id-crypto-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    return {
      db,
      cleanup: async () => {
        try {
          await db.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    };
  }

  async function seedFixedHashCredential(db: SqliteDatabase): Promise<void> {
    await db.transaction([
      {
        sql: "INSERT INTO identity_accounts(id,authentication_mode,status,created_at) VALUES ('acct-crypto','account','active','2026-01-01T00:00:00.000Z')"
      },
      {
        sql: "INSERT INTO identity_login_devices(id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary) VALUES ('dev-crypto','acct-crypto',?,NULL,NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)",
        params: [FIXED_HASH]
      },
      {
        sql: "INSERT INTO identity_device_credential_generations(id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at) VALUES ('gen-crypto','dev-crypto',1,?,'2026-01-01T00:00:00.000Z',NULL,'login',NULL)",
        params: [FIXED_HASH]
      }
    ]);
  }

  it('the same presented key resolves under the injected hash and misses under the real one', async () => {
    const owner = await openTempOwner();
    try {
      // Open FIRST: the store's open() is what applies the identity domain
      // migrations; seeding a fresh owner database before it found no
      // identity_accounts table (T1259 E-IDH ordering defect).
      const viaInjection = await openSqliteDeviceAuthorizationStore(owner.db, {
        crypto: fixedHashCrypto
      });
      await seedFixedHashCredential(owner.db);
      const principal = await viaInjection.resolveDevicePrincipal({ deviceKey: 'presented-key' });
      expect(principal).toMatchObject({
        deviceId: 'dev-crypto',
        accountId: 'acct-crypto',
        generation: 1
      });

      // Same database, default (real) hash: the row seeded under the fake
      // hash is invisible — the capability, not the store, decides the lookup.
      const viaDefault = await openSqliteDeviceAuthorizationStore(owner.db);
      expect(await viaDefault.resolveDevicePrincipal({ deviceKey: 'presented-key' })).toBeNull();
    } finally {
      await owner.cleanup();
    }
  });

  it('without a default or injected capability, hashing fails closed with a typed error', async () => {
    const owner = await openTempOwner();
    setDefaultIdentityCrypto(undefined);
    try {
      const store = await openSqliteDeviceAuthorizationStore(owner.db);
      let caught: unknown;
      try {
        await store.resolveDevicePrincipal({ deviceKey: 'presented-key' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(IdentityCryptoError);
      expect(caught).toMatchObject({ code: 'identity_crypto_missing' });
    } finally {
      setDefaultIdentityCrypto(nodeIdentityCrypto);
      await owner.cleanup();
    }
  });
});
