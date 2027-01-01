import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { IdentityCryptoError, nodeIdentityCrypto, type IdentityCryptoPort } from '@keeco/identity';
import type { SqliteDriverPort } from '@keeco/storage/driver';

import { openMobileAuthorizationCache } from '../apps/mobile/host/authorization-cache.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/**
 * M1 device authorization cache adaptation (A05 host side).
 *
 * Asserts only what the seam owns: identity's schema is applied on the mobile
 * owner driver, the native crypto bridge is required (never defaulted on a
 * device host), and the cache answers a MISS honestly — including across a
 * restart. Identity's own suites own seed/lookup/deadline semantics; nothing
 * here re-states them. Sources only — nothing runs during development.
 */

async function withDriver(
  work: (context: { readonly driver: SqliteDriverPort; readonly path: string }) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-auth-cache-'));
  const path = join(directory, 'keeco.sqlite3');
  const database = new DatabaseSync(path);
  const driver = await MobileSqliteDriver.open(new NodeSqliteBinding(path, database));
  try {
    await work({ driver, path });
  } finally {
    try {
      await driver.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

const lookup = { deviceKey: 'device-key-unknown', scopeKey: 'session:s1:artifact.write' };

describe('data: mobile authorization cache adaptation', () => {
  it('applies the identity schema on the mobile driver and exposes the frozen port', async () => {
    await withDriver(async ({ driver }) => {
      const cache = await openMobileAuthorizationCache(driver, { crypto: nodeIdentityCrypto });
      const tables = await driver.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      );
      const names = tables.rows.map((row) => String(row['name']));
      expect(names).toContain('identity_device_authorization_cache');
      expect(names).toContain('identity_device_credential_generations');
      // One store: the minimal port is the store itself, not a second authority.
      expect(cache.port).toBe(cache.store);
    });
  });

  it('refuses to open without a native crypto bridge', async () => {
    await withDriver(async ({ driver }) => {
      await expect(
        openMobileAuthorizationCache(driver, {} as { crypto: IdentityCryptoPort })
      ).rejects.toThrow('需要原生 IdentityCryptoPort 桥接');
      await expect(
        openMobileAuthorizationCache(driver, {
          crypto: { sha256Hex: 1 } as unknown as IdentityCryptoPort
        })
      ).rejects.toBeInstanceOf(IdentityCryptoError);
    });
  });

  it('answers an unknown credential as a typed miss, never as an allow', async () => {
    await withDriver(async ({ driver }) => {
      const { port } = await openMobileAuthorizationCache(driver, { crypto: nodeIdentityCrypto });
      expect(await port.resolveDevicePrincipal({ deviceKey: lookup.deviceKey })).toBeNull();
      expect(
        await port.cacheAuthorization({
          ...lookup,
          decision: { allowed: true, reason: 'test' }
        })
      ).toEqual({ stored: false, cause: 'unknown_credential' });
      expect(await port.cachedAuthorization(lookup)).toEqual({
        hit: false,
        cause: 'unknown_credential'
      });
    });
  });

  it('keeps a miss a miss across a restart of the same owner file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-auth-cache-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      const first = new DatabaseSync(path);
      const firstDriver = await MobileSqliteDriver.open(new NodeSqliteBinding(path, first));
      const opened = await openMobileAuthorizationCache(firstDriver, {
        crypto: nodeIdentityCrypto
      });
      await opened.store.cachedAuthorization(lookup);
      await firstDriver.close();

      const second = new DatabaseSync(path);
      const secondDriver = await MobileSqliteDriver.open(new NodeSqliteBinding(path, second));
      const reopened = await openMobileAuthorizationCache(secondDriver, {
        crypto: nodeIdentityCrypto
      });
      // Reopening re-runs migrations idempotently and never invents an entry.
      expect(await reopened.port.cachedAuthorization(lookup)).toEqual({
        hit: false,
        cause: 'unknown_credential'
      });
      await secondDriver.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
