import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEV_FALLBACK_KEY_ID,
  SecretsBox,
  SecretsError,
  generateMasterKey,
  prepareRotation
} from '@keeco/secrets';

/**
 * Vectors produced by the legacy Go implementation (crypto/aes + cipher.NewGCM,
 * base64(nonce||ct||tag)) with key = bytes 1..32 and nonce = bytes 200..211.
 * Generated outside this repo (scratch sandbox); pinning them keeps the Node
 * box byte-compatible with rows the old system sealed.
 */
const GO_KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const GO_VECTOR_NO_AAD = {
  ciphertext: 'yMnKy8zNzs/Q0dLT9LT4tMPi6f23SFJ0BMQMQ5s7DzBveyDV2jAoKxGiy8QWNsFtgkt9',
  plaintext: 'linkeedeck-compat-probe'
};
const GO_VECTOR_AAD = {
  ciphertext: 'yMnKy8zNzs/Q0dLT9LT4tMPi6f23SFJ0BMQMQ5s7DzBveyBU3ZNa4qz07gWW8Q6EPHaW',
  plaintext: 'linkeedeck-compat-probe',
  aad: new TextEncoder().encode('tenant-a/provider-1')
};
const GO_VECTOR_DEV_KEY = {
  // Sealed under sha256("tlaic-secrets-dev-master-key") — the historical
  // development master key every old dev deployment used implicitly.
  ciphertext: 'yMnKy8zNzs/Q0dLTYhMtJhvkr6SIEIYvv4v1AcLw2UBdiFmbYT+TURdrYYQoOWQ0zQ==',
  plaintext: 'historical-dev-secret'
};
const GO_VECTOR_UNICODE = {
  ciphertext: 'Enivc2knTP+TpGWwx3MEyZNTnBpKtIxSGqGtl3DS/YR8x3z5/Fe7NULs6mKxQr1Cs5zU',
  plaintext: 'sk-中文-ключ-🔐'
};

describe('secrets box', () => {
  it('decrypts ciphertext produced by the legacy Go box (no AAD)', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    expect(box.decrypt(GO_VECTOR_NO_AAD.ciphertext)).toBe(GO_VECTOR_NO_AAD.plaintext);
  });

  it('decrypts legacy ciphertext sealed with AAD when the same AAD is supplied', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    expect(box.decrypt(GO_VECTOR_AAD.ciphertext, GO_VECTOR_AAD.aad)).toBe(GO_VECTOR_AAD.plaintext);
    // AAD is authenticated: the wrong AAD must fail, not fall through.
    expect(() =>
      box.decrypt(GO_VECTOR_AAD.ciphertext, new TextEncoder().encode('tenant-b/provider-9'))
    ).toThrow(SecretsError);
  });

  it('round-trips unicode and bytes the old gateway forwarded verbatim', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    const sealed = box.encrypt(GO_VECTOR_UNICODE.plaintext);
    expect(box.decrypt(sealed)).toBe(GO_VECTOR_UNICODE.plaintext);
    expect(box.decrypt(GO_VECTOR_UNICODE.ciphertext)).toBe(GO_VECTOR_UNICODE.plaintext);
  });

  it('produces a different ciphertext per call (random nonce) with equal plaintext', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    const first = box.encrypt('same secret');
    const second = box.encrypt('same secret');
    expect(first).not.toBe(second);
    expect(box.decrypt(first)).toBe('same secret');
    expect(box.decrypt(second)).toBe('same secret');
  });

  it('fails loudly on tampered ciphertext and wrong key, without leaking material', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    const sealed = box.encrypt('sk-live-do-not-leak');
    const blob = Buffer.from(sealed, 'base64');
    blob[blob.length - 1]! ^= 0x01; // flip one tag bit
    const tampered = blob.toString('base64');
    let error: unknown;
    try {
      box.decrypt(tampered);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SecretsError);
    const message = error instanceof Error ? error.message : '';
    expect(message).not.toContain('sk-live-do-not-leak');
    const otherBox = new SecretsBox({ masterKey: generateMasterKey() });
    expect(() => otherBox.decrypt(sealed)).toThrow(SecretsError);
  });

  it('rejects malformed ciphertext and malformed master keys', () => {
    const box = new SecretsBox({ masterKey: GO_KEY });
    expect(() => box.decrypt('not base64 !!!')).toThrow(
      '密文不是旧格式的 base64(nonce||ciphertext||tag)。'
    );
    expect(() => box.decrypt(Buffer.from('short').toString('base64'))).toThrow(
      '密文不是旧格式的 base64(nonce||ciphertext||tag)。'
    );
    expect(() => new SecretsBox({ masterKey: 'c2hvcnQ=' })).toThrow(SecretsError); // 5 bytes
    expect(() => new SecretsBox({ masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQ' })).toThrow(
      SecretsError
    );
  });

  it('requires an explicit decision when no master key is configured', () => {
    expect(() => new SecretsBox({})).toThrow(/No master key configured/);
  });

  it('reads the historical dev master key only under explicit opt-in', () => {
    const dev = new SecretsBox({ allowDevFallback: true });
    expect(dev.decrypt(GO_VECTOR_DEV_KEY.ciphertext)).toBe(GO_VECTOR_DEV_KEY.plaintext);
    const info = dev.decryptWithKeyInfo(GO_VECTOR_DEV_KEY.ciphertext);
    expect(info.keyId).toBe(DEV_FALLBACK_KEY_ID);
    expect(info.activeKeyId).toBe(DEV_FALLBACK_KEY_ID);
    // Pin the dev seed itself: the fallback must use exactly the legacy
    // sha256("tlaic-secrets-dev-master-key") key, so passing it explicitly as
    // a master key opens the same rows — accidental seed changes would fail.
    const devKeyBase64 = createHash('sha256')
      .update('tlaic-secrets-dev-master-key')
      .digest('base64');
    expect(new SecretsBox({ masterKey: devKeyBase64 }).decrypt(GO_VECTOR_DEV_KEY.ciphertext)).toBe(
      GO_VECTOR_DEV_KEY.plaintext
    );
    // A real key must NOT open dev rows…
    const real = new SecretsBox({ masterKey: GO_KEY });
    expect(() => real.decrypt(GO_VECTOR_DEV_KEY.ciphertext)).toThrow(SecretsError);
    // …and the dev box must not open real-key rows.
    expect(() => dev.decrypt(GO_VECTOR_NO_AAD.ciphertext)).toThrow(SecretsError);
  });

  it('decrypts with retired keys during a rotation window and flags re-encryption', () => {
    const previous = generateMasterKey();
    const oldBox = new SecretsBox({ masterKey: previous });
    const sealed = oldBox.encrypt('rotate me');
    const rotatedBox = new SecretsBox({
      masterKey: generateMasterKey(),
      previousMasterKeys: [previous]
    });
    const info = rotatedBox.decryptWithKeyInfo(sealed);
    expect(info.plaintext).toBe('rotate me');
    expect(info.needsReencryption).toBe(true);
    expect(info.keyId).not.toBe(info.activeKeyId);
    expect(rotatedBox.sealedByActiveKey(sealed)).toBe(false);
    // The old box still reads its own rows; the new active one cannot yet.
    expect(rotatedBox.decrypt(sealed)).toBe('rotate me');
    expect(() => new SecretsBox({ masterKey: generateMasterKey() }).decrypt(sealed)).toThrow(
      SecretsError
    );
    // Duplicate previous keys are tolerated; one equal to the active key is
    // ignored rather than registering a phantom slot.
    const active = generateMasterKey();
    const duplicated = new SecretsBox({
      masterKey: active,
      previousMasterKeys: [previous, previous, active]
    });
    expect(duplicated.keyIds).toHaveLength(2);
  });

  it('re-encrypts rows under the active key with verified round-trip (two-phase)', () => {
    const devKeyBase64 = createHash('sha256')
      .update('tlaic-secrets-dev-master-key')
      .digest('base64');
    const legacyBox = new SecretsBox({ allowDevFallback: true });
    const rows = [
      {
        storage: 'model_providers',
        locator: 'tenant-a/provider-1',
        ciphertext: legacyBox.encrypt('sk-legacy-one')
      },
      {
        storage: 'model_providers',
        locator: 'tenant-a/provider-2',
        ciphertext: legacyBox.encrypt('sk-legacy-two')
      }
    ];
    // A keyring without the dev key cannot open the legacy rows; preparation
    // is all-or-nothing, so the whole batch aborts instead of half-rotating.
    const cannotRead = new SecretsBox({ masterKey: generateMasterKey() });
    expect(() => prepareRotation(cannotRead, rows)).toThrow(SecretsError);

    const box = new SecretsBox({
      masterKey: generateMasterKey(),
      previousMasterKeys: [devKeyBase64]
    });
    const prepared = prepareRotation(box, rows);
    expect(prepared).toHaveLength(2);
    // The apply step would write these; verify the simulated outcome.
    for (const item of prepared) {
      expect(item.previousKeyId).not.toBe(box.activeKeyId);
      expect(box.sealedByActiveKey(item.ciphertext)).toBe(true);
      expect(box.decrypt(item.ciphertext)).toBe(
        item.record.locator.endsWith('1') ? 'sk-legacy-one' : 'sk-legacy-two'
      );
      expect(item.previousCiphertext).toBe(item.record.ciphertext);
    }
    // One tampered row aborts the entire batch — no partial rotation.
    const poisoned = [
      ...rows,
      { storage: 'model_providers', locator: 'tenant-a/provider-3', ciphertext: '!!!!' }
    ];
    expect(() => prepareRotation(box, poisoned)).toThrow(SecretsError);
  });
});
