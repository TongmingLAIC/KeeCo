/**
 * Platform crypto capability port for the identity domain (E 批/EC-07 M1).
 *
 * The mobile shared-business subset — device authorization cache lookups and
 * device-trust credential resolution — hashes every presented device key with
 * SHA-256 before it touches SQLite, and pairing code minting needs a random
 * url-safe token. Hermes/JSC runtimes have no synchronous sha256 in the
 * standard library, so the capability is injectable: hosts implement it over
 * their native bridge, run `identityCryptoConformanceChecks()` against it, and
 * the desktop barrel (index.ts) installs the Node reference implementation as
 * the process default so existing consumers are unchanged.
 *
 * `hashSessionToken` in store.ts is the desktop convenience over the same
 * semantics: sha256 of the UTF-8 bytes, hex digest. Key-hash columns written
 * by either path are identical.
 */
export interface IdentityCryptoPort {
  /** SHA-256 of the UTF-8 bytes of `text`, lowercase hex digest. */
  sha256Hex(text: string): string;
  /** 32 random bytes as unpadded base64url (43 chars) — token material. */
  randomUrlSafeToken(): string;
}

/** Members every implementation must carry. */
export const IDENTITY_CRYPTO_MEMBERS = ['sha256Hex', 'randomUrlSafeToken'] as const;

export class IdentityCryptoError extends Error {
  readonly code: 'identity_crypto_shape' | 'identity_crypto_missing';
  constructor(code: 'identity_crypto_shape' | 'identity_crypto_missing', message: string) {
    super(message);
    this.name = 'IdentityCryptoError';
    this.code = code;
  }
}

/** Composition-time structural check for host-supplied capabilities. */
export function assertIdentityCryptoShape(
  candidate: unknown
): asserts candidate is IdentityCryptoPort {
  if (typeof candidate !== 'object' || candidate === null) {
    throw new IdentityCryptoError(
      'identity_crypto_shape',
      'Identity crypto capability is not an object'
    );
  }
  const missing = IDENTITY_CRYPTO_MEMBERS.filter(
    (member) => typeof (candidate as Record<string, unknown>)[member] !== 'function'
  );
  if (missing.length > 0) {
    throw new IdentityCryptoError(
      'identity_crypto_shape',
      `Identity crypto capability is missing members: ${missing.join(', ')}`
    );
  }
}

let defaultIdentityCrypto: IdentityCryptoPort | undefined;

/**
 * Register (or clear, for tests) the process default. The Node barrel calls
 * this at module load; portable hosts call it once with their bridge.
 * Idempotent — last registration wins.
 */
export function setDefaultIdentityCrypto(crypto: IdentityCryptoPort | undefined): void {
  defaultIdentityCrypto = crypto;
}

export function requireDefaultIdentityCrypto(): IdentityCryptoPort {
  if (!defaultIdentityCrypto) {
    throw new IdentityCryptoError(
      'identity_crypto_missing',
      'No identity crypto capability available: pass one via store options or register it with setDefaultIdentityCrypto first (the Node barrel does this automatically)'
    );
  }
  return defaultIdentityCrypto;
}

export interface IdentityCryptoConformanceCheck {
  group: 'digest' | 'token';
  name: string;
  run(crypto: IdentityCryptoPort): void;
}

const SHA256_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SHA256_KEECO = 'b89495d8e11c692b993907978626ad3dd0e52d10f9719a03117f373d4a1827a9';
const SHA256_DUANYUN = '632cabbed2539f1abf58bb6a12c97b334e534739b93d4348b702dfcbe4da15bd';

/**
 * Portable conformance checks (no test-runner imports; hosts map them to
 * their own runner). Known-answer constants derived against Node 24
 * node:crypto; passing them proves key-hash columns written by the host match
 * the desktop authority byte-for-byte.
 */
export function identityCryptoConformanceChecks(): IdentityCryptoConformanceCheck[] {
  return [
    {
      group: 'digest',
      name: 'sha256Hex known-answer vectors (empty / ascii / multibyte utf-8)',
      run(crypto) {
        const expect = (actual: string, expected: string, label: string) => {
          if (actual !== expected) {
            throw new Error(`${label}：预期 ${expected}，实际 ${actual}。`);
          }
        };
        expect(crypto.sha256Hex(''), SHA256_EMPTY, "sha256Hex('')");
        expect(crypto.sha256Hex('keeco'), SHA256_KEECO, "sha256Hex('keeco')");
        expect(crypto.sha256Hex('端云'), SHA256_DUANYUN, "sha256Hex('端云')");
      }
    },
    {
      group: 'token',
      name: 'randomUrlSafeToken shape (43 chars base64url) and non-repeatability',
      run(crypto) {
        const token = crypto.randomUrlSafeToken();
        if (token.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(token)) {
          throw new Error(`randomUrlSafeToken 生成了格式错误的材料：${token}`);
        }
        if (crypto.randomUrlSafeToken() === token) {
          throw new Error('randomUrlSafeToken 重复了材料——不是安全随机源。');
        }
      }
    }
  ];
}
