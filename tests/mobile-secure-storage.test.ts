import { describe, expect, it } from 'vitest';

import {
  DEVICE_CREDENTIAL_KEY,
  MobileSecureStorageError,
  openMobileSecureStorage,
  type SecureStorageBinding
} from '../apps/mobile/src/secure-storage.js';

/** In-memory stand-in for a platform keystore; no protection, only shape. */
function fakeBinding(seed: Record<string, string> = {}): SecureStorageBinding & {
  entries: Map<string, string>;
  failGet: string | null;
  failSet: string | null;
  failDelete: string | null;
} {
  const entries = new Map<string, string>(Object.entries(seed));
  const binding = {
    entries,
    failGet: null as string | null,
    failSet: null as string | null,
    failDelete: null as string | null,
    get(key: string): string | null {
      if (binding.failGet !== null) throw new Error(binding.failGet);
      return entries.get(key) ?? null;
    },
    set(key: string, value: string): void {
      if (binding.failSet !== null) throw new Error(binding.failSet);
      entries.set(key, value);
    },
    delete(key: string): void {
      if (binding.failDelete !== null) throw new Error(binding.failDelete);
      entries.delete(key);
    }
  };
  return binding;
}

describe('secure storage shape', () => {
  it('refuses a binding that does not implement the port', () => {
    expect(() =>
      openMobileSecureStorage({ get: () => null } as unknown as SecureStorageBinding)
    ).toThrow(/缺少 set\(\)/);
    expect(() => openMobileSecureStorage(undefined as unknown as SecureStorageBinding)).toThrow(
      /must be an object/u
    );
  });
});

describe('device credential slot', () => {
  it('round-trips the credential and keeps it out of any other key', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    storage.saveDeviceCredential('cred-1');
    expect(storage.loadDeviceCredential()).toBe('cred-1');
    expect([...binding.entries.keys()]).toEqual([DEVICE_CREDENTIAL_KEY]);
  });

  it('reports a miss as null rather than an error', () => {
    expect(openMobileSecureStorage(fakeBinding()).loadDeviceCredential()).toBeNull();
  });

  it('sees the same value after a restart over the same keystore', () => {
    const binding = fakeBinding();
    openMobileSecureStorage(binding).saveDeviceCredential('cred-1');
    expect(openMobileSecureStorage(binding).loadDeviceCredential()).toBe('cred-1');
  });

  it('refuses an empty credential without changing the stored one', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    storage.saveDeviceCredential('cred-1');
    expect(() => storage.saveDeviceCredential('')).toThrow(/非空字符串/);
    expect(storage.loadDeviceCredential()).toBe('cred-1');
  });

  it('bounds the credential by bytes, not code units', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    storage.saveDeviceCredential('cred-1');
    // 4096 two-byte characters = 8192 bytes (at the bound) — allowed.
    storage.saveDeviceCredential('é'.repeat(4096));
    // 4097 = 8194 bytes — refused, and the bound value stays.
    expect(() => storage.saveDeviceCredential('é'.repeat(4097))).toThrow(/超过 8192 字节/);
    expect(storage.loadDeviceCredential()).toBe('é'.repeat(4096));
  });

  it('clears the slot and treats clearing an absent slot as done', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    storage.saveDeviceCredential('cred-1');
    storage.clearDeviceCredential();
    expect(storage.loadDeviceCredential()).toBeNull();
    expect(() => storage.clearDeviceCredential()).not.toThrow();
  });

  it('classifies a platform read failure without echoing the value', () => {
    const binding = fakeBinding({ [DEVICE_CREDENTIAL_KEY]: 'secret-value' });
    binding.failGet = 'keychain error while reading secret-value';
    const storage = openMobileSecureStorage(binding);
    let caught: unknown;
    try {
      storage.loadDeviceCredential();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MobileSecureStorageError);
    expect((caught as MobileSecureStorageError).code).toBe('mobile_secure_storage_unreadable');
    expect((caught as Error).message).not.toContain('secret-value');
  });

  it('refuses a non-string entry instead of coercing it', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    (binding.entries as Map<string, unknown>).set(DEVICE_CREDENTIAL_KEY, 7);
    expect(() => storage.loadDeviceCredential()).toThrow(/mobile_secure_storage_unreadable/u);
  });

  it('classifies write and delete failures', () => {
    const binding = fakeBinding();
    const storage = openMobileSecureStorage(binding);
    binding.failSet = 'keystore locked';
    expect(() => storage.saveDeviceCredential('cred-1')).toThrow(
      /mobile_secure_storage_unwritable/u
    );
    expect(storage.loadDeviceCredential()).toBeNull();
    binding.failDelete = 'keystore locked';
    expect(() => storage.clearDeviceCredential()).toThrow(/mobile_secure_storage_unremovable/u);
  });
});
