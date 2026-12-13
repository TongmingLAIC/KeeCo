import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Node barrel AND the portable subpath, side by side: the compat assertions
// below prove the extraction preserved object/class identity rather than
// forking a second copy.
import {
  AccountIdentityError,
  LoginDeviceError,
  describeLoginDevice as describeFromBarrel,
  SqlAccountIdentityStore,
  openSqliteAccountIdentityStore
} from '@keeco/identity';
import {
  AccountIdentityError as PortableAccountIdentityError,
  LoginDeviceError as PortableLoginDeviceError,
  describeLoginDevice,
  SqlAccountIdentityStore as PortableStore,
  openSqliteAccountIdentityStore as openPortableStore
} from '@keeco/identity/portable';
import { SqliteDatabase } from '@keeco/storage';

/**
 * Shared-portability slice (2026-10-22): the neutral account/login-device
 * contracts and the SQLite account store close without Node builtins, `pg`
 * or Cordis, the portable subpath exposes them, and every old Node export
 * keeps its identity. WRITTEN, NOT RUN during development; the supervisor's
 * unified verification executes this file.
 */

const metadata = { ip: null, userAgent: 'keeco-portable-test' } as const;

async function withTempDatabase(
  work: (db: Awaited<ReturnType<typeof SqliteDatabase.open>>) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-identity-portable-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  try {
    await work(db);
  } finally {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

describe('data: identity portable subpath compatibility', () => {
  it('keeps the same error class objects as the Node barrel', () => {
    expect(PortableAccountIdentityError).toBe(AccountIdentityError);
    expect(PortableLoginDeviceError).toBe(LoginDeviceError);
    const accountFailure = new PortableAccountIdentityError('account_unavailable');
    expect(accountFailure).toBeInstanceOf(AccountIdentityError);
    const deviceFailure = new LoginDeviceError('DEVICE_BLOCKED');
    expect(deviceFailure).toBeInstanceOf(PortableLoginDeviceError);
  });

  it('exposes one and the same store class and helper behavior', () => {
    expect(PortableStore).toBe(SqlAccountIdentityStore);
    expect(describeLoginDevice('Mozilla/5.0 (Android 15; Mobile)')).toEqual(
      describeFromBarrel('Mozilla/5.0 (Android 15; Mobile)')
    );
  });

  it('keeps the Node barrel default crypto behavior with no explicit capability', async () => {
    await withTempDatabase(async (db) => {
      // No `crypto` option: the barrel-installed Node default must serve
      // token hashing/minting exactly as before the extraction.
      const store = await openSqliteAccountIdentityStore(db, {
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 600_000
      });
      const first = await store.localDefault(metadata);
      const second = await store.localDefault(metadata);
      expect(second.login.principal.authentication.accountId).toBe(
        first.login.principal.authentication.accountId
      );
      const principal = await store.resolve(first.login.token);
      expect(principal?.authentication.accountId).toBe(
        first.login.principal.authentication.accountId
      );
    });
  });

  it('serves the same default account through the portable store class', async () => {
    await withTempDatabase(async (db) => {
      const store = await openPortableStore(db, {
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 600_000
      });
      const first = await store.localDefault(metadata);
      expect(first.login.token.startsWith('acs_')).toBe(true);
      const again = await store.localDefault(metadata);
      expect(again.login.principal.authentication.accountId).toBe(
        first.login.principal.authentication.accountId
      );
    });
  });
});
