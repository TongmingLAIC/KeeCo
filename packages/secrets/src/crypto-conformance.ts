import { toHex, type SecretsCrypto } from './crypto-port.js';

/**
 * Portable conformance suite for the secrets crypto capability (E 批/EC-07
 * M2), in the same shape as the SQLite driver conformance suite: pure-data
 * checks with no test-runner imports, so any host maps them onto its own
 * runner. A host that passes every check against its native bridge
 * implementation carries the same semantics as the Node reference — including
 * byte-level AES-256-GCM compatibility with legacy and desktop-encrypted
 * rows, which known-answer vectors pin down (structural round-trips alone
 * would let a home-grown cipher pass).
 *
 * Known-answer constants were derived against Node 24's node:crypto.
 */
export interface SecretsCryptoConformanceCheck {
  group: 'digest' | 'random' | 'base64' | 'aes-gcm' | 'text';
  name: string;
  run(crypto: SecretsCrypto): void;
}

function fail(message: string): never {
  throw new Error(message);
}

function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) fail(`${label}: expected ${String(expected)}, got ${String(actual)}`);
}

const SHA256_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SHA256_KEECO = 'b89495d8e11c692b993907978626ad3dd0e52d10f9719a03117f373d4a1827a9';
const SHA256_DUANYUN = '632cabbed2539f1abf58bb6a12c97b334e534739b93d4348b702dfcbe4da15bd';
/** AES-256-GCM, all-zero 32-byte key and 12-byte IV, empty plaintext (NIST). */
const GCM_ZERO_TAG = '530f8afbc74536b9a963b4f1c4cb738b';
/** AES-256-GCM, all-zero key/IV, plaintext 'keeco' (derived, pinned). */
const GCM_KEECO_TAG = '659477806cf1a37ad567d35f809ca17a';
const B64_BYTES_0_15 = 'AAECAwQFBgcICQoLDA0ODw==';

export function secretsCryptoConformanceChecks(): SecretsCryptoConformanceCheck[] {
  const zeroKey = new Uint8Array(32);
  const zeroNonce = new Uint8Array(12);

  const digest: SecretsCryptoConformanceCheck[] = [
    {
      group: 'digest',
      name: 'sha256 known-answer vectors (empty / ascii / multibyte utf-8)',
      run(crypto) {
        expectEqual(toHex(crypto.sha256(new Uint8Array(0))), SHA256_EMPTY, 'sha256(empty)');
        expectEqual(
          toHex(crypto.sha256(crypto.utf8Encode('keeco'))),
          SHA256_KEECO,
          "sha256('keeco')"
        );
        expectEqual(
          toHex(crypto.sha256(crypto.utf8Encode('端云'))),
          SHA256_DUANYUN,
          "sha256('端云')"
        );
      }
    },
    {
      group: 'digest',
      name: 'sha256 does not mutate its input',
      run(crypto) {
        const input = crypto.utf8Encode('immutable');
        const before = toHex(input);
        crypto.sha256(input);
        expectEqual(toHex(input), before, 'input preserved');
      }
    }
  ];

  const random: SecretsCryptoConformanceCheck[] = [
    {
      group: 'random',
      name: 'randomBytes honors length, allows zero, never repeats 32 bytes',
      run(crypto) {
        expectEqual(crypto.randomBytes(32).length, 32, 'length 32');
        expectEqual(crypto.randomBytes(0).length, 0, 'length 0');
        const a = toHex(crypto.randomBytes(32));
        const b = toHex(crypto.randomBytes(32));
        if (a === b) fail('两次 32 字节抽取碰撞——不是安全随机源');
      }
    }
  ];

  const base64: SecretsCryptoConformanceCheck[] = [
    {
      group: 'base64',
      name: 'standard alphabet with padding, known bytes 0..15 vector',
      run(crypto) {
        const bytes = new Uint8Array(Array.from({ length: 16 }, (_, index) => index));
        expectEqual(crypto.base64Encode(bytes), B64_BYTES_0_15, 'base64(0..15)');
        expectEqual(crypto.base64Encode(new Uint8Array([0])), 'AA==', 'base64(0x00)');
        expectEqual(crypto.base64Encode(new Uint8Array([0, 1])), 'AAE=', 'base64(0x00 0x01)');
        expectEqual(crypto.base64Encode(new Uint8Array(0)), '', 'base64(empty)');
      }
    },
    {
      group: 'base64',
      name: 'decode round-trips encode',
      run(crypto) {
        const payload = crypto.randomBytes(37);
        const decoded = crypto.base64Decode(crypto.base64Encode(payload));
        expectEqual(toHex(decoded), toHex(payload), 'decode(encode(x)) === x');
      }
    },
    {
      group: 'base64',
      name: 'strict decode rejects invalid chars, wrong length, non-canonical tail',
      run(crypto) {
        const rejects = (text: string) => {
          let threw = false;
          try {
            crypto.base64Decode(text);
          } catch {
            threw = true;
          }
          if (!threw) fail(`base64Decode(${JSON.stringify(text)}) 未抛出异常`);
        };
        rejects('A'); // length % 4
        rejects('AB!#'); // invalid character
        rejects('AAAA='); // padding not at the end of a valid group
        rejects('QR=='); // decodes 0x41 but re-encodes 'QQ=='
      }
    }
  ];

  const gcm: SecretsCryptoConformanceCheck[] = [
    {
      group: 'aes-gcm',
      name: 'known-answer tags (NIST zero vector, pinned ascii vector)',
      run(crypto) {
        const empty = crypto.aes256GcmSeal(zeroKey, zeroNonce, new Uint8Array(0));
        expectEqual(toHex(empty.ciphertext), '', 'empty ciphertext');
        expectEqual(toHex(empty.tag), GCM_ZERO_TAG, 'NIST zero-vector tag');
        const keeco = crypto.aes256GcmSeal(zeroKey, zeroNonce, crypto.utf8Encode('keeco'));
        expectEqual(toHex(keeco.tag), GCM_KEECO_TAG, "pinned 'keeco' tag");
      }
    },
    {
      group: 'aes-gcm',
      name: 'seal/open round-trip with and without AAD',
      run(crypto) {
        const key = crypto.randomBytes(32);
        const nonce = crypto.randomBytes(12);
        const plaintext = crypto.utf8Encode('端云 round-trip ✓');
        const aad = crypto.utf8Encode('row-locator');
        const sealed = crypto.aes256GcmSeal(key, nonce, plaintext, aad);
        const opened = crypto.aes256GcmOpen(key, nonce, sealed.ciphertext, sealed.tag, aad);
        if (opened === null) fail('带匹配 AAD 的密封对 open 返回 null');
        expectEqual(crypto.utf8Decode(opened), crypto.utf8Decode(plaintext), 'aad round-trip');
        const bare = crypto.aes256GcmSeal(key, nonce, plaintext);
        const bareOpened = crypto.aes256GcmOpen(key, nonce, bare.ciphertext, bare.tag);
        if (bareOpened === null) fail('不带 AAD 的密封对 open 返回 null');
        expectEqual(crypto.utf8Decode(bareOpened), crypto.utf8Decode(plaintext), 'bare round-trip');
      }
    },
    {
      group: 'aes-gcm',
      name: 'authentication failures return null (tamper tag/ct, wrong key/aad)',
      run(crypto) {
        const key = crypto.randomBytes(32);
        const nonce = crypto.randomBytes(12);
        const plaintext = crypto.utf8Encode('tamper');
        const aad = crypto.utf8Encode('aad');
        const sealed = crypto.aes256GcmSeal(key, nonce, plaintext, aad);
        const tamperedTag = new Uint8Array(sealed.tag);
        tamperedTag[0] = tamperedTag[0]! ^ 1;
        if (crypto.aes256GcmOpen(key, nonce, sealed.ciphertext, tamperedTag, aad) !== null) {
          fail('篡改的 tag 通过了认证');
        }
        const tamperedCt = new Uint8Array(sealed.ciphertext);
        tamperedCt[0] = tamperedCt[0]! ^ 1;
        if (crypto.aes256GcmOpen(key, nonce, tamperedCt, sealed.tag, aad) !== null) {
          fail('篡改的密文通过了认证');
        }
        if (
          crypto.aes256GcmOpen(
            crypto.randomBytes(32),
            nonce,
            sealed.ciphertext,
            sealed.tag,
            aad
          ) !== null
        ) {
          fail('错误密钥通过了认证');
        }
        if (
          crypto.aes256GcmOpen(
            key,
            nonce,
            sealed.ciphertext,
            sealed.tag,
            crypto.utf8Encode('other')
          ) !== null
        ) {
          fail('错误 AAD 通过了认证');
        }
        if (crypto.aes256GcmOpen(key, nonce, sealed.ciphertext, sealed.tag) !== null) {
          fail('缺少 AAD 却通过了认证');
        }
      }
    },
    {
      group: 'aes-gcm',
      name: 'distinct nonces produce distinct ciphertexts',
      run(crypto) {
        const key = crypto.randomBytes(32);
        const plaintext = crypto.utf8Encode('nonce spread');
        const first = crypto.aes256GcmSeal(key, crypto.randomBytes(12), plaintext);
        const second = crypto.aes256GcmSeal(key, crypto.randomBytes(12), plaintext);
        if (toHex(first.ciphertext) === toHex(second.ciphertext)) {
          fail('两个 nonce 产生了相同密文');
        }
      }
    }
  ];

  const text: SecretsCryptoConformanceCheck[] = [
    {
      group: 'text',
      name: 'utf-8 round-trips ascii, multibyte and surrogate pairs',
      run(crypto) {
        const samples = ['ascii', '端云', 'emoji 🚀 pair', ''];
        for (const sample of samples) {
          expectEqual(crypto.utf8Decode(crypto.utf8Encode(sample)), sample, `round-trip ${sample}`);
        }
      }
    }
  ];

  return [...digest, ...random, ...base64, ...gcm, ...text];
}
