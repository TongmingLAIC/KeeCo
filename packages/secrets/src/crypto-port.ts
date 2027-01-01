import { SecretsError } from './errors.js';

/**
 * Platform crypto capability port (E 批/EC-07 M2). The secrets domain logic —
 * keyring management, the base64(nonce||ciphertext||tag) envelope, rotation
 * two-phase — is pure TypeScript and must run on non-Node hosts (mobile
 * independent execution unseals provider credentials through SecretsBox).
 * Every Node builtin it used to touch lives behind this port instead: hosts
 * implement it over their native bridge (or WebCrypto where a synchronous
 * bridge is not available, the host keeps the box on its own thread); the Node
 * reference implementation is `nodeSecretsCrypto` in crypto-node.ts and the
 * package barrel installs it as the process default so existing desktop
 * consumers are unchanged.
 *
 * All methods are synchronous by design: SecretsBox's frozen surface
 * (encrypt/decrypt/decryptWithKeyInfo) is synchronous, so a host that only has
 * async crypto must bridge it synchronously (pre-computation or native sync
 * call) rather than reshape the domain API.
 */
export interface SecretsCrypto {
  /** SHA-256 digest of exact bytes. */
  sha256(input: Uint8Array): Uint8Array;
  /** Cryptographically secure random bytes of exactly `length`. */
  randomBytes(length: number): Uint8Array;
  /** UTF-8 encoding/decoding — TextEncoder availability differs across hosts. */
  utf8Encode(text: string): Uint8Array;
  utf8Decode(bytes: Uint8Array): string;
  /**
   * Standard-alphabet base64 WITH padding. `base64Decode` is strict: it throws
   * on invalid characters, wrong length, or non-canonical trailing bits — the
   * canonicality round-trip the domain uses to reject malformed key/ciphertext
   * material relies on it.
   */
  base64Encode(bytes: Uint8Array): string;
  base64Decode(text: string): Uint8Array;
  /** AES-256-GCM seal. Key must be 32 bytes, nonce 12 bytes; tag is 16 bytes. */
  aes256GcmSeal(
    key: Uint8Array,
    nonce: Uint8Array,
    plaintext: Uint8Array,
    aad?: Uint8Array
  ): { ciphertext: Uint8Array; tag: Uint8Array };
  /** AES-256-GCM open. Returns null exactly on authentication failure. */
  aes256GcmOpen(
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    tag: Uint8Array,
    aad?: Uint8Array
  ): Uint8Array | null;
}

/** Members every SecretsCrypto implementation must carry. */
export const SECRETS_CRYPTO_MEMBERS = [
  'sha256',
  'randomBytes',
  'utf8Encode',
  'utf8Decode',
  'base64Encode',
  'base64Decode',
  'aes256GcmSeal',
  'aes256GcmOpen'
] as const;

/** Composition-time structural check for host-supplied crypto capabilities. */
export function assertSecretsCryptoShape(candidate: unknown): asserts candidate is SecretsCrypto {
  if (typeof candidate !== 'object' || candidate === null) {
    throw new SecretsError('secret_crypto_shape', '密钥加密能力不是对象');
  }
  const missing = SECRETS_CRYPTO_MEMBERS.filter(
    (member) => typeof (candidate as Record<string, unknown>)[member] !== 'function'
  );
  if (missing.length > 0) {
    throw new SecretsError('secret_crypto_shape', `密钥加密能力缺少成员：${missing.join(', ')}`);
  }
}

/** Pure lowercase hex of bytes (no platform dependency). */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

/** Pure byte concatenation (no platform dependency). */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
