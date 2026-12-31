import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { assertSecretsCryptoShape, type SecretsCrypto } from './crypto-port.js';

/**
 * Node reference implementation of the secrets crypto port. The package barrel
 * installs it as the process default, so desktop consumers construct boxes
 * exactly as before; a host runs `secretsCryptoConformanceChecks()` against
 * its own implementation to prove the same semantics before substituting it.
 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*(?:==|=)?$/;

export const nodeSecretsCrypto: SecretsCrypto = {
  sha256(input) {
    return new Uint8Array(createHash('sha256').update(input).digest());
  },
  randomBytes(length) {
    return new Uint8Array(randomBytes(length));
  },
  utf8Encode(text) {
    return new Uint8Array(Buffer.from(text, 'utf8'));
  },
  utf8Decode(bytes) {
    return Buffer.from(bytes).toString('utf8');
  },
  base64Encode(bytes) {
    return Buffer.from(bytes).toString('base64');
  },
  base64Decode(text) {
    // Buffer.from ignores invalid characters and tolerates non-canonical
    // trailing bits; strictness comes from the pattern check plus a
    // decode→encode round-trip comparison.
    if (text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
      throw new TypeError('base64 输入不是规范的标准 base64');
    }
    const raw = Buffer.from(text, 'base64');
    if (raw.toString('base64') !== text) {
      throw new TypeError('base64 输入不是规范的标准 base64');
    }
    return new Uint8Array(raw);
  },
  aes256GcmSeal(key, nonce, plaintext, aad) {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    if (aad) cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { ciphertext: new Uint8Array(ciphertext), tag: new Uint8Array(cipher.getAuthTag()) };
  },
  aes256GcmOpen(key, nonce, ciphertext, tag, aad) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      if (aad) decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
    } catch {
      return null;
    }
  }
};

assertSecretsCryptoShape(nodeSecretsCrypto);
