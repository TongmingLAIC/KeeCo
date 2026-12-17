import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  DuplicateEmailError,
  IdentityService,
  InMemoryIdentityStore,
  LoginThrottle,
  SqlIdentityStore,
  hashPassword,
  verifyPassword,
  verifyPasswordDetailed,
  type IdentityStore
} from '@keeco/identity';

const BASE_MS = Date.parse('2026-09-17T00:00:00Z');

interface StackHandle {
  store: IdentityStore;
  pool?: Pool;
  cleanup?: () => Promise<void>;
}

function makeService(handle: StackHandle, clockMs: { value: number }) {
  return new IdentityService({
    store: handle.store,
    tenantId: 'tenant-a',
    now: () => new Date(clockMs.value),
    makeId: () => newEntityId()
  });
}

function identityContract(
  backend: string,
  make: () => Promise<StackHandle> | StackHandle,
  clean?: () => Promise<void>
) {
  describe(`identity store contract (${backend})`, () => {
    let handle: StackHandle;
    let clockMs: { value: number };
    let service: IdentityService;
    beforeEach(async () => {
      if (clean) await clean();
      handle = await make();
      clockMs = { value: BASE_MS };
      service = makeService(handle, clockMs);
    });
    afterEach(async () => {
      if (handle.cleanup) await handle.cleanup();
      else await handle.pool?.end();
    });

    it('creates users, finds them case-insensitively and rejects duplicates', async () => {
      const user = await service.createUser({
        email: 'Alice@Example.com',
        displayName: 'Alice',
        password: 'correct-horse-battery'
      });
      expect(user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(user.email).toBe('alice@example.com');
      expect(user.roles).toEqual(['member']);
      expect(user.status).toBe('active');
      const found = await handle.store.findUserByEmail('tenant-a', 'ALICE@example.COM');
      expect(found?.id).toBe(user.id);
      expect(await handle.store.findUserByEmail('tenant-a', 'nobody@example.com')).toBeNull();
      expect(await handle.store.findUserByEmail('other-tenant', 'alice@example.com')).toBeNull();
      await expect(
        service.createUser({
          email: 'alice@example.com',
          displayName: 'A2',
          password: 'long-enough'
        })
      ).rejects.toThrow(DuplicateEmailError);
      const listed = await service.listUsers();
      expect(listed.map((entry) => entry.email)).toEqual(['alice@example.com']);
    });

    it('hashes and verifies passwords; unknown formats never authenticate', async () => {
      const stored = await hashPassword('s3cret-password');
      expect(stored.startsWith('$pbkdf2-sha256$600000$')).toBe(true);
      await expect(verifyPassword('s3cret-password', stored)).resolves.toBe(true);
      const truncated = stored.split('$');
      truncated[4] = Buffer.from(truncated[4]!, 'base64url').subarray(0, 1).toString('base64url');
      expect(await verifyPasswordDetailed('s3cret-password', truncated.join('$'))).toBe(false);
      await expect(verifyPassword('wrong-password', stored)).resolves.toBe(false);
      await expect(verifyPassword('s3cret-password', '$sha256$deadbeef$cafe')).resolves.toBe(false);
      await expect(verifyPassword('s3cret-password', 'not-a-hash')).resolves.toBe(false);
    });

    it('rejects retired weak hashes without any upgrade path', async () => {
      const legacy = createHash('sha256').update('historical:password').digest('hex');
      expect(await verifyPasswordDetailed('password', legacy)).toBe(false);
      const adaptive = await hashPassword('independent-password');
      expect(await verifyPasswordDetailed('independent-password', adaptive)).toBe('pbkdf2');
    });
    // Account sessions, password changes and revocation are exercised through
    // AccountIdentityService + HTTP in account-identity.pg.test.ts and the
    // account-auth-cutover isolated acceptance, not the retired member service.
  });
}

identityContract('in-memory', () => ({ store: new InMemoryIdentityStore() }));

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  identityContract('PostgreSQL', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `identity_contract_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const cleanup = async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    };
    try {
      await migrateTestSchema(pool, schema);
    } catch (error) {
      await cleanup();
      throw error;
    }
    return { store: new SqlIdentityStore(postgresEngine(pool, { detached: true })), pool, cleanup };
  });
}

describe('LoginThrottle', () => {
  it('does not self-evict a locked or accumulating key when the map is at capacity', () => {
    const now = BASE_MS;
    const throttle = new LoginThrottle({ maxAttempts: 2, lockoutMs: 60_000, now: () => now });

    // Lock the oldest key, then fill the remaining 9,999 slots.
    throttle.recordFailure('victim-locked');
    expect(throttle.recordFailure('victim-locked').locked).toBe(true);
    for (let i = 0; i < 9_999; i += 1) {
      throttle.recordFailure(`spray-${i}`);
    }

    // Retrying the locked oldest key must stay locked, not self-evict and unlock.
    const retryLocked = throttle.recordFailure('victim-locked');
    expect(retryLocked.locked).toBe(true);
    expect(retryLocked.attempt.remaining).toBe(0);

    // Same for an existing key one failure away from lockout at map capacity.
    const throttle2 = new LoginThrottle({ maxAttempts: 2, lockoutMs: 60_000, now: () => now });
    expect(throttle2.recordFailure('victim-pending').locked).toBe(false);
    for (let i = 0; i < 9_999; i += 1) {
      throttle2.recordFailure(`spray-${i}`);
    }
    const secondFailure = throttle2.recordFailure('victim-pending');
    expect(secondFailure.locked).toBe(true);
    expect(secondFailure.attempt.remaining).toBe(0);

    // Retrying a locked non-oldest key must not evict an unrelated active key.
    throttle2.recordFailure('spray-0');
    expect(throttle2.status('spray-0').locked).toBe(true);
    expect(throttle2.recordFailure('spray-0').locked).toBe(true);
    expect(throttle2.status('victim-pending').locked).toBe(true);
  });

  it('evicts unlocked entries before active lockouts when new keys arrive at capacity', () => {
    const now = BASE_MS;
    const throttle = new LoginThrottle({ maxAttempts: 2, lockoutMs: 60_000, now: () => now });

    // Lock the oldest key, then spray 10,000 distinct unlocked keys to force eviction.
    throttle.recordFailure('victim-locked');
    expect(throttle.recordFailure('victim-locked').locked).toBe(true);
    for (let i = 0; i < 10_000; i += 1) {
      throttle.recordFailure(`spray-${i}`);
    }

    // Active lockout must survive unlocked-spray pressure; oldest unlocked spray entry is evicted instead.
    const victim = throttle.status('victim-locked');
    expect(victim.locked).toBe(true);
    expect(victim.attempt.remaining).toBe(0);
    expect(victim.attempt.retryAfterSeconds).toBe(60);
    expect(throttle.status('spray-0').attempt.remaining).toBe(2);
    expect(throttle.status('spray-9999').attempt.remaining).toBe(1);
  });

  it('evicts the soonest-expiring lockout when all entries at capacity are locked', () => {
    let now = BASE_MS;
    const throttle = new LoginThrottle({ maxAttempts: 2, lockoutMs: 60_000, now: () => now });

    // Insert late-locked first (unlocked), then fill and lock 9,999 keys earlier.
    throttle.recordFailure('late-locked');
    now += 1_000;
    for (let i = 0; i < 9_999; i += 1) {
      throttle.recordFailure(`bulk-${i}`);
      throttle.recordFailure(`bulk-${i}`);
    }
    // Lock late-locked 30s later so it has a longer remaining lockout than bulk-*.
    now += 30_000;
    expect(throttle.recordFailure('late-locked').locked).toBe(true);

    // A new key at full locked capacity should evict a soonest-expiring lockout (bulk-0), not late-locked.
    now += 1;
    throttle.recordFailure('new-key');
    expect(throttle.status('late-locked').locked).toBe(true);
    expect(throttle.status('late-locked').attempt.retryAfterSeconds).toBe(60);
    expect(throttle.status('bulk-0').locked).toBe(false);
    expect(throttle.status('bulk-0').attempt.remaining).toBe(2);
    expect(throttle.status('new-key').attempt.remaining).toBe(1);
  });
});
