import { SecretsError } from './errors.js';
import { concatBytes, toHex, type SecretsCrypto } from './crypto-port.js';

/**
 * Credential encryption at rest, byte-compatible with the legacy Go
 * `platform/secrets` box: AES-256-GCM over a 12-byte random nonce, serialized
 * as standard-base64(nonce || ciphertext || tag). Rows encrypted by the old
 * system decrypt as-is; rows this package writes decrypt there too. A keyring
 * keeps a bounded set of retired keys readable so rotation is a two-step
 * (rotate key → re-encrypt rows → retire old key), never a flag day.
 *
 * E 批/EC-07: the implementation is platform-neutral — every crypto/text/
 * base64 primitive goes through an injected `SecretsCrypto` capability so the
 * same keyring and envelope logic runs on non-Node hosts (mobile independent
 * execution unseals provider credentials here). The Node barrel
 * (index.ts) installs `nodeSecretsCrypto` as the process default, so desktop
 * consumers keep the exact frozen constructor; portable hosts either pass
 * their capability per instance or register one with
 * `setDefaultSecretsCrypto` before first use. With neither, construction
 * fails closed with `secret_crypto_missing` — never a silent weaker cipher.
 */

const KEY_SIZE = 32;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;

/** Seed of the legacy deterministic development master key. */
const DEV_MASTER_KEY_SEED = 'tlaic-secrets-dev-master-key';
/** Key id reported for the legacy dev fallback so imported rows are visible. */
export const DEV_FALLBACK_KEY_ID = 'legacy-dev-fallback';

export interface SecretsBoxOptions {
  /** Active master key: standard base64 of exactly 32 bytes. */
  masterKey?: string;
  /** Retired keys, newest-first, kept readable during a rotation window. */
  previousMasterKeys?: readonly string[];
  /**
   * Explicit opt-in to the legacy deterministic development key when no
   * masterKey is configured. Development/local only: it exists so historical
   * dev-encrypted rows round-trip and can be re-encrypted to a real key.
   * Production assemblies must configure a real master key.
   */
  allowDevFallback?: boolean;
}

interface KeyringKey {
  /** Stable identifier derived from the key material; never the material. */
  id: string;
  raw: Uint8Array;
  active: boolean;
}

export interface DecryptionInfo {
  plaintext: string;
  /** Keyring slot that authenticated the ciphertext. */
  keyId: string;
  /** The keyring's active slot — mismatch means the row needs re-encryption. */
  activeKeyId: string;
  /** True when decrypted by a retired (or legacy-dev) key. */
  needsReencryption: boolean;
}

export interface RotationRecord {
  /** Storage/table name the row lives in — for errors and applying updates. */
  storage: string;
  /** Row locator (id, tenant…) the apply step will target. */
  locator: string;
  /** Existing base64(nonce||ct||tag) value. */
  ciphertext: string;
  /** Additional authenticated data, when the row was sealed with one. */
  aad?: Uint8Array;
}

export interface PreparedRotation {
  record: RotationRecord;
  /** New ciphertext under the active key (AAD preserved). */
  ciphertext: string;
  /** The value the apply step can roll back to. */
  previousCiphertext: string;
  /** Slot that opened the old ciphertext. */
  previousKeyId: string;
}

let defaultSecretsCrypto: SecretsCrypto | undefined;

/**
 * Register (or clear, for tests) the process default crypto capability. The
 * Node barrel calls this at module load; portable hosts call it once with
 * their bridge implementation. Idempotent — last registration wins.
 */
export function setDefaultSecretsCrypto(crypto: SecretsCrypto | undefined): void {
  defaultSecretsCrypto = crypto;
}

export function requireDefaultSecretsCrypto(): SecretsCrypto {
  if (!defaultSecretsCrypto) {
    throw new SecretsError(
      'secret_crypto_missing',
      'No secrets crypto capability available: pass one to the constructor or register it with setDefaultSecretsCrypto first (the Node barrel does this automatically)'
    );
  }
  return defaultSecretsCrypto;
}

function keyIdOf(crypto: SecretsCrypto, raw: Uint8Array): string {
  return toHex(crypto.sha256(raw)).slice(0, 16);
}

function decodeMasterKey(crypto: SecretsCrypto, encoded: string, label: string): Uint8Array {
  let raw: Uint8Array;
  try {
    // Strict decode throws on invalid characters and non-canonical tails.
    raw = crypto.base64Decode(encoded);
  } catch {
    throw new SecretsError('secret_invalid_master_key', `${label} is not valid base64`);
  }
  if (raw.length !== KEY_SIZE) {
    throw new SecretsError(
      'secret_invalid_master_key',
      `${label} must be standard base64 of exactly ${KEY_SIZE} bytes`
    );
  }
  return raw;
}

function legacyDevMasterKey(crypto: SecretsCrypto): Uint8Array {
  return crypto.sha256(crypto.utf8Encode(DEV_MASTER_KEY_SEED));
}

/** Fresh random master key, standard base64 — for bootstrap and rotation. */
export function generateMasterKeyWith(crypto: SecretsCrypto): string {
  return crypto.base64Encode(crypto.randomBytes(KEY_SIZE));
}

function seal(
  crypto: SecretsCrypto,
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array
): Uint8Array {
  const { ciphertext, tag } = crypto.aes256GcmSeal(key, nonce, plaintext, aad);
  return concatBytes([nonce, ciphertext, tag]);
}

function open(
  crypto: SecretsCrypto,
  key: Uint8Array,
  blob: Uint8Array,
  aad?: Uint8Array
): Uint8Array | null {
  if (blob.length < NONCE_SIZE + TAG_SIZE) return null;
  const nonce = blob.subarray(0, NONCE_SIZE);
  const body = blob.subarray(NONCE_SIZE, blob.length - TAG_SIZE);
  const tag = blob.subarray(blob.length - TAG_SIZE);
  return crypto.aes256GcmOpen(key, nonce, body, tag, aad);
}

export class SecretsBox {
  private readonly keys: KeyringKey[];
  private readonly crypto: SecretsCrypto;

  constructor(options: SecretsBoxOptions = {}, crypto?: SecretsCrypto) {
    this.crypto = crypto ?? requireDefaultSecretsCrypto();
    this.keys = [];
    if (options.masterKey !== undefined) {
      const raw = decodeMasterKey(this.crypto, options.masterKey, 'masterKey');
      this.keys.push({ id: keyIdOf(this.crypto, raw), raw, active: true });
    } else if (options.allowDevFallback) {
      this.keys.push({
        id: DEV_FALLBACK_KEY_ID,
        raw: legacyDevMasterKey(this.crypto),
        active: true
      });
    } else {
      throw new SecretsError(
        'secret_invalid_master_key',
        'No master key configured. Provide masterKey (base64, 32 bytes) or explicitly set allowDevFallback for local development.'
      );
    }
    const seen = new Set([this.keys[0]!.id]);
    (options.previousMasterKeys ?? []).forEach((encoded, index) => {
      const raw = decodeMasterKey(this.crypto, encoded, `previousMasterKeys[${index}]`);
      const id = keyIdOf(this.crypto, raw);
      if (seen.has(id)) return;
      seen.add(id);
      this.keys.push({ id, raw, active: false });
    });
  }

  get activeKeyId(): string {
    return this.keys[0]!.id;
  }

  get keyIds(): string[] {
    return this.keys.map((key) => key.id);
  }

  /** Seals plaintext under the active key: base64(nonce||ct||tag), AAD optional. */
  encrypt(plaintext: string, aad?: Uint8Array): string {
    return this.crypto.base64Encode(
      seal(
        this.crypto,
        this.keys[0]!.raw,
        this.crypto.randomBytes(NONCE_SIZE),
        this.crypto.utf8Encode(plaintext),
        aad
      )
    );
  }

  /** Decrypts and fails loudly on tamper or unknown key (never silently). */
  decrypt(ciphertext: string, aad?: Uint8Array): string {
    return this.decryptWithKeyInfo(ciphertext, aad).plaintext;
  }

  /**
   * Decrypts and reports which keyring slot authenticated the row, so
   * imported or not-yet-rotated rows are visible instead of silently kept
   * under a retired key.
   */
  decryptWithKeyInfo(ciphertext: string, aad?: Uint8Array): DecryptionInfo {
    let blob: Uint8Array;
    try {
      blob = this.crypto.base64Decode(ciphertext);
    } catch {
      throw new SecretsError(
        'secret_ciphertext_malformed',
        '密文不是旧格式的 base64(nonce||ciphertext||tag)。'
      );
    }
    if (blob.length < NONCE_SIZE + TAG_SIZE) {
      throw new SecretsError(
        'secret_ciphertext_malformed',
        '密文不是旧格式的 base64(nonce||ciphertext||tag)。'
      );
    }
    for (const key of this.keys) {
      const plaintext = open(this.crypto, key.raw, blob, aad);
      if (plaintext !== null) {
        return {
          plaintext: this.crypto.utf8Decode(plaintext),
          keyId: key.id,
          activeKeyId: this.keys[0]!.id,
          needsReencryption: key.id !== this.keys[0]!.id
        };
      }
    }
    // Message carries slot ids only — never key material or plaintext.
    throw new SecretsError(
      'secret_decrypt_failed',
      `Ciphertext did not authenticate under any keyring slot (tried ${this.keys.map((k) => k.id).join(', ')}). Tampered row or missing retired key.`
    );
  }

  /**
   * True when the box can authenticate the ciphertext with the ACTIVE key —
   * cheap gate for "already rotated" checks without exposing plaintext.
   */
  sealedByActiveKey(ciphertext: string, aad?: Uint8Array): boolean {
    let blob: Uint8Array;
    try {
      blob = this.crypto.base64Decode(ciphertext);
    } catch {
      return false;
    }
    return (
      blob.length >= NONCE_SIZE + TAG_SIZE &&
      open(this.crypto, this.keys[0]!.raw, blob, aad) !== null
    );
  }
}

/**
 * Two-phase key rotation, mirroring the legacy `secretsrotation.Prepare`:
 * every record is opened with the current keyring, re-sealed under the ACTIVE
 * key (AAD preserved) and verified to round-trip before any row is returned.
 * All-or-nothing — one bad record aborts the batch — and storage-agnostic:
 * the caller applies the prepared ciphertexts inside its own transaction, so
 * re-encryption never touches a source database it did not choose to write.
 */
export function prepareRotation(
  box: SecretsBox,
  records: readonly RotationRecord[]
): PreparedRotation[] {
  const prepared: PreparedRotation[] = [];
  for (const record of records) {
    if (!record.storage.trim() || !record.locator.trim() || !record.ciphertext.trim()) {
      throw new SecretsError(
        'secret_ciphertext_malformed',
        'Rotation record metadata is incomplete (storage/locator/ciphertext required)'
      );
    }
    const info = box.decryptWithKeyInfo(record.ciphertext, record.aad);
    const rotated = box.encrypt(info.plaintext, record.aad);
    if (box.decrypt(rotated, record.aad) !== info.plaintext) {
      throw new SecretsError(
        'secret_decrypt_failed',
        `Rotated ciphertext did not round-trip at ${record.storage}/${record.locator}`
      );
    }
    prepared.push({
      record,
      ciphertext: rotated,
      previousCiphertext: record.ciphertext,
      previousKeyId: info.keyId
    });
  }
  return prepared;
}
