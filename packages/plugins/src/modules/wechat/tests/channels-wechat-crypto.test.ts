import { createCipheriv, createDecipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  wecomDecrypt,
  wecomEncrypt,
  wecomSignature,
  wecomVerify
} from '@keeco/plugins/connections/channels/wecom';
import {
  wechatDecrypt,
  wechatEncrypt,
  wechatSignature,
  wechatVerify
} from '@keeco/plugins/connections/channels/wechat';

const key = Buffer.alloc(32, 0x6b);
const encodingKey = key.toString('base64').slice(0, -1);
const receiver = 'trusted-receiver';

// Independent protocol framing: one 32-byte PKCS#7 pad, with Node padding off.
function seal(plain: Buffer): string {
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64');
}
function frame(message: string): Buffer {
  const bytes = Buffer.from(message);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.alloc(16, 0x72), length, bytes, Buffer.from(receiver)]);
}
function padded(message: string): Buffer {
  const plain = frame(message);
  const amount = 32 - (plain.length % 32);
  return Buffer.concat([plain, Buffer.alloc(amount, amount)]);
}

describe.each([
  ['wecom', wecomDecrypt, wecomEncrypt, wecomSignature, wecomVerify],
  ['wechat', wechatDecrypt, wechatEncrypt, wechatSignature, wechatVerify]
] as const)('%s platform callback crypto', (_provider, decrypt, encrypt, sign, verify) => {
  it.each(Array.from({ length: 32 }, (_, index) => index + 1))(
    'accepts a platform ciphertext with exactly %i padding bytes',
    (amount) => {
      const length = (32 - amount - ((20 + Buffer.byteLength(receiver)) % 32) + 32) % 32;
      const message = 'x'.repeat(length);
      expect(padded(message).at(-1)).toBe(amount);
      expect(decrypt(encodingKey, seal(padded(message)))).toEqual([message, receiver]);
    }
  );

  it('preserves UTF-8 message bytes and the exact receiver trailer', () => {
    const message = '你好，KeeCo 🐨';
    expect(decrypt(encodingKey, seal(padded(message)))).toEqual([message, receiver]);
  });

  it('rejects ciphertext aligned only to an AES block instead of the protocol block', () => {
    const plain = frame('');
    const amount = 16 - (plain.length % 16);
    const malformed = Buffer.concat([plain, Buffer.alloc(amount, amount)]);
    expect(malformed.length % 32).toBe(16);
    expect(() => decrypt(encodingKey, seal(malformed))).toThrowError(
      expect.objectContaining({ code: 'channel_invalid' })
    );
  });

  it('encrypts one protocol padding layer that an independent decoder can consume', () => {
    const message = '平台回调';
    const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
    decipher.setAutoPadding(false);
    const raw = Buffer.from(encrypt(encodingKey, message, receiver), 'base64');
    expect(raw.length % 32).toBe(0);
    const plain = Buffer.concat([decipher.update(raw), decipher.final()]);
    const amount = plain.at(-1)!;
    expect(amount).toBeGreaterThanOrEqual(1);
    expect(amount).toBeLessThanOrEqual(32);
    expect([...plain.subarray(-amount)]).toEqual(Array(amount).fill(amount));
    expect(plain.subarray(16, -amount)).toEqual(frame(message).subarray(16));
  });

  it.each(['zero', 'too-large', 'nonuniform'] as const)(
    'rejects malformed %s padding with a bounded channel error',
    (kind) => {
      const plain = padded('a');
      if (kind === 'zero') plain[plain.length - 1] = 0;
      else if (kind === 'too-large') plain[plain.length - 1] = 33;
      else plain[plain.length - 2] = 0;
      expect(() => decrypt(encodingKey, seal(plain))).toThrowError(
        expect.objectContaining({ code: 'channel_invalid' })
      );
    }
  );

  it('rejects a non-ASCII forged signature without throwing a Buffer length error', () => {
    const signature = sign('token', '123', 'nonce', 'ciphertext');
    expect(verify('token', '123', 'nonce', 'ciphertext', signature.toUpperCase())).toBe(true);
    expect(verify('token', '123', 'nonce', 'ciphertext', '界'.repeat(signature.length))).toBe(
      false
    );
  });
});
