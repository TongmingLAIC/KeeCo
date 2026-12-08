/**
 * M1 OS secure-storage seam (A05 host side, design E/07).
 *
 * M1 keeps a device credential across restarts: the credential's hash lives in
 * the SQLite authorization cache (A02's `DeviceAuthorizationStore`), but
 * the credential ITSELF must sit in the platform keystore. This module is that
 * seam and nothing more — it never encrypts, never hashes, and never keeps a
 * plaintext copy anywhere else.
 *
 * Honest preconditions, stated rather than worked around:
 *
 * - The host supplies a synchronous native binding (iOS Keychain, Android
 *   Keystore, a TPM-backed store). There is no in-memory fallback and no file
 *   fallback: if M1 could not resolve `os_secure_storage`, the host must not
 *   construct this at all (`resolveMobileTier` reports the missing capability).
 * - The binding protects values at rest. This adapter only namespaces keys,
 *   bounds sizes and turns binding failures into typed refusals. It does not
 *   decide which credential is current — rotation is the pairing flow's job,
 *   and saving a new value replaces the slot atomically from the caller's view.
 * - A refusal never echoes the stored value; binding errors are classified,
 *   not forwarded verbatim.
 *
 * The slot is deliberately single: one device credential per app container.
 * Multiple accounts on one device are separate M1 containers, not extra slots
 * in one keystore namespace.
 */

/** The native store a device shell implements over its platform keystore. */
export interface SecureStorageBinding {
  /** Returns the stored string, or null when the key is absent. */
  get(key: string): string | null;
  /** Writes or replaces one entry. Throws when the platform refuses. */
  set(key: string, value: string): void;
  /** Removes one entry; removing an absent key is not an error. */
  delete(key: string): void;
}

export const DEVICE_CREDENTIAL_KEY = 'keeco.device-credential';

/** Bytes, not code units: a multibyte credential must not slip past the bound. */
const MAX_KEY_BYTES = 128;
const MAX_VALUE_BYTES = 8 * 1024;

const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

export type SecureStorageFailure =
  | 'mobile_secure_storage_unwritable'
  | 'mobile_secure_storage_unreadable'
  | 'mobile_secure_storage_unremovable';

export class MobileSecureStorageError extends Error {
  constructor(readonly code: SecureStorageFailure) {
    super(code);
    this.name = 'MobileSecureStorageError';
  }
}

const encoder = new TextEncoder();

function byteLength(value: string): number {
  return encoder.encode(value).length;
}

/**
 * Shape check before use. A binding that only half-implements the port would
 * fail later, mid-pairing, with the user already halfway through — refuse at
 * open instead.
 */
export function assertSecureStorageBindingShape(binding: SecureStorageBinding): void {
  if (binding === undefined || binding === null || typeof binding !== 'object') {
    throw new TypeError('secure storage binding must be an object');
  }
  for (const method of ['get', 'set', 'delete'] as const) {
    if (typeof binding[method] !== 'function') {
      throw new TypeError(`secure storage binding is missing ${method}()`);
    }
  }
}

function assertKey(key: string): void {
  // Keys are chosen by this module, never by callers or the network; a key
  // that could address another app's entry is refused rather than prefixed.
  if (!KEY_PATTERN.test(key) || byteLength(key) > MAX_KEY_BYTES) {
    throw new TypeError(`secure storage key refused: ${JSON.stringify(key.slice(0, 32))}`);
  }
}

function assertValue(value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('secure storage value must be a non-empty string');
  }
  if (byteLength(value) > MAX_VALUE_BYTES) {
    throw new TypeError(`secure storage value exceeds ${MAX_VALUE_BYTES} bytes`);
  }
}

/**
 * Opens the keystore seam. The binding is the host's; this object owns only
 * the device-credential slot.
 */
export class MobileSecureStorage {
  private constructor(private readonly binding: SecureStorageBinding) {}

  static open(binding: SecureStorageBinding): MobileSecureStorage {
    assertSecureStorageBindingShape(binding);
    return new MobileSecureStorage(binding);
  }

  /** The credential, or null when none was ever saved (a miss, not a failure). */
  loadDeviceCredential(): string | null {
    assertKey(DEVICE_CREDENTIAL_KEY);
    // Typed as unknown: a misbehaving binding (a native bridge returning a
    // number, or undefined) is refused below rather than coerced to a string.
    let stored: unknown;
    try {
      stored = this.binding.get(DEVICE_CREDENTIAL_KEY);
    } catch {
      // The platform error text may quote the entry; classify instead.
      throw new MobileSecureStorageError('mobile_secure_storage_unreadable');
    }
    if (stored === null || stored === undefined) return null;
    if (typeof stored !== 'string' || stored.length === 0) {
      throw new MobileSecureStorageError('mobile_secure_storage_unreadable');
    }
    return stored;
  }

  /** Replaces the slot. Empty, oversize or unwritable values never land. */
  saveDeviceCredential(value: string): void {
    assertValue(value);
    assertKey(DEVICE_CREDENTIAL_KEY);
    try {
      this.binding.set(DEVICE_CREDENTIAL_KEY, value);
    } catch {
      throw new MobileSecureStorageError('mobile_secure_storage_unwritable');
    }
  }

  clearDeviceCredential(): void {
    assertKey(DEVICE_CREDENTIAL_KEY);
    try {
      this.binding.delete(DEVICE_CREDENTIAL_KEY);
    } catch {
      throw new MobileSecureStorageError('mobile_secure_storage_unremovable');
    }
  }
}

export function openMobileSecureStorage(binding: SecureStorageBinding): MobileSecureStorage {
  return MobileSecureStorage.open(binding);
}
