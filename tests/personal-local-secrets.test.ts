import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import {
  SecretsAccess,
  SecretsBox,
  SecretsError,
  type HostMasterKeyProvider,
  type MasterKeyMaterial,
  type MasterKeyState,
  type RotationRecord
} from '@keeco/secrets';

/**
 * T03 host master key port — sources only, never executed during development.
 * The provider below is an in-memory stand-in for the OS bridge A05 owns; no
 * real keychain, no dev-key fallback anywhere in these assertions.
 */

function material(): MasterKeyMaterial {
  const key = new Uint8Array(randomBytes(32));
  // Slot ids follow the FROZEN domain rule (SecretsBox keyIdOf): sha256 of the
  // material, lowercase hex, first 16 chars — never a base64 spelling of the
  // key itself. A mismatch here is a fixture bug, not a production bug.
  return { keyId: createHash('sha256').update(key).digest('hex').slice(0, 16), key };
}

/** Scriptable fake of the frozen HostMasterKeyProvider shape. */
class FakeProvider implements HostMasterKeyProvider {
  readonly id = 'fake-host-key';
  rotated: MasterKeyMaterial[] = [];
  retiredIds: string[] = [];
  private slots = new Map<string, MasterKeyMaterial>();
  constructor(
    private letState: MasterKeyState,
    active?: MasterKeyMaterial,
    historical: MasterKeyMaterial[] = []
  ) {
    if (active) this.slots.set('active', active);
    for (const item of historical) this.slots.set(item.keyId, item);
  }
  setState(next: MasterKeyState): void {
    this.letState = next;
  }
  async state(): Promise<MasterKeyState> {
    return this.letState;
  }
  async current(): Promise<MasterKeyMaterial> {
    const active = this.slots.get('active');
    if (!active) throw new SecretsError('secret_key_missing', 'no active material');
    return active;
  }
  async historical(keyId: string): Promise<MasterKeyMaterial | null> {
    return this.slots.get(keyId) ?? null;
  }
  async rotate(next: MasterKeyMaterial): Promise<void> {
    const active = this.slots.get('active');
    if (active) this.retiredIds = [...this.retiredIds, active.keyId];
    this.slots.set(next.keyId, next);
    this.slots.set('active', next);
    this.letState = 'available';
    this.rotated = [...this.rotated, next];
  }
  async retiredKeyIds(): Promise<readonly string[]> {
    return this.retiredIds;
  }
}

describe('data: personal local secrets fail-closed states', () => {
  it('batches waiting callers before checking the host and observes subsequent locks', async () => {
    const active = material();
    let checks = 0;
    let state: MasterKeyState = 'available';
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const access = new SecretsAccess({
      state: async () => {
        checks++;
        return state;
      },
      current: async () => {
        reading.resolve();
        await release.promise;
        return active;
      },
      historical: async () => null
    });
    const first = Promise.all([access.box(), access.box(), access.box()]);
    await reading.promise;
    state = 'locked';
    const late = Promise.allSettled([access.box(), access.box(), access.box()]);
    release.resolve();
    const boxes = await first;
    expect(new Set(boxes).size).toBe(1);
    expect(await late).toEqual(
      Array(3).fill(
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({ code: 'secret_key_locked' })
        })
      )
    );
    expect(checks).toBe(2);
    state = 'available';
    await access.box();
    expect(checks).toBe(3);
  });

  it('drops an invalidated in-flight ring and observes replacement of a named key slot', async () => {
    let active = material();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const access = new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'master', key: active.key }),
      historical: async () => null,
      retiredKeyIds: async () => {
        reading.resolve();
        await release.promise;
        return [];
      }
    });
    const first = access.box();
    await reading.promise;
    active = material();
    access.refresh();
    const next = access.box();
    release.resolve();
    expect((await first).activeKeyId).toBe(active.keyId);
    expect((await next).activeKeyId).toBe(active.keyId);
    active = material();
    expect((await access.box()).activeKeyId).toBe(active.keyId);
  });

  for (const [state, code] of [
    ['locked', 'secret_key_locked'],
    ['missing', 'secret_key_missing'],
    ['unsupported', 'secret_key_unsupported']
  ] as const) {
    it(`state ${state} fails box/seal/unseal closed with ${code}`, async () => {
      const access = new SecretsAccess(new FakeProvider(state));
      expect(await access.state()).toBe(state);
      await expect(access.box()).rejects.toMatchObject({ code });
      await expect(access.seal('secret')).rejects.toMatchObject({ code });
      await expect(access.unseal('anything')).rejects.toMatchObject({ code });
    });
  }

  it('rejects malformed provider material instead of degrading', async () => {
    const short = { ...material(), key: new Uint8Array(31) };
    const provider = new FakeProvider('available', short);
    await expect(new SecretsAccess(provider).box()).rejects.toMatchObject({
      code: 'secret_invalid_master_key'
    });
  });
});

describe('data: personal local secrets roundtrip and rotation', () => {
  it('seals and unseals under the active key', async () => {
    const active = material();
    const access = new SecretsAccess(new FakeProvider('available', active));
    const sealed = await access.seal('roundtrip-payload');
    expect(sealed).not.toContain('roundtrip-payload');
    expect(await access.unseal(sealed)).toBe('roundtrip-payload');
    expect(await access.sealedByActiveKey(sealed)).toBe(true);
  });

  it('still unseals rows from a retired key during the rotation window', async () => {
    const oldKey = material();
    const newKey = material();
    // Rows sealed under the old key by a previous process.
    const legacy = new SecretsBox({ masterKey: Buffer.from(oldKey.key).toString('base64') });
    const oldSealed = await legacy.encrypt('pre-rotation-row');
    const provider = new FakeProvider('available', newKey, [oldKey]);
    provider.retiredIds = [oldKey.keyId];
    const access = new SecretsAccess(provider);
    expect(await access.sealedByActiveKey(oldSealed)).toBe(false);
    expect(await access.unseal(oldSealed)).toBe('pre-rotation-row');
    // New writes go to the active key.
    expect(await access.sealedByActiveKey(await access.seal('fresh'))).toBe(true);
  });

  it('propagates a genuine decrypt failure after one bounded refresh retry', async () => {
    const active = material();
    const otherKey = material();
    const stranger = new SecretsBox({ masterKey: Buffer.from(otherKey.key).toString('base64') });
    const foreign = await stranger.encrypt('not-ours');
    const access = new SecretsAccess(new FakeProvider('available', active));
    await expect(access.unseal(foreign)).rejects.toMatchObject({ code: 'secret_decrypt_failed' });
  });
});

describe('data: personal local secrets bootstrap', () => {
  it('provisions fresh material on a missing provider that supports rotate', async () => {
    const provider = new FakeProvider('missing');
    const access = new SecretsAccess(provider);
    const provisioned = await access.bootstrap();
    expect(provisioned.key.byteLength).toBe(32);
    expect(provider.rotated).toHaveLength(1);
    expect(await access.state()).toBe('available');
    const sealed = await access.seal('after-bootstrap');
    expect(await access.unseal(sealed)).toBe('after-bootstrap');
  });

  it('refuses to bootstrap providers without rotate support or with a key present', async () => {
    const inert: HostMasterKeyProvider = {
      state: async () => 'missing',
      current: async () => {
        throw new SecretsError('secret_key_missing', 'missing');
      },
      historical: async () => null
    };
    await expect(new SecretsAccess(inert).bootstrap()).rejects.toMatchObject({
      code: 'secret_key_unsupported'
    });
    const provisioned = new FakeProvider('available', material());
    await expect(new SecretsAccess(provisioned).bootstrap()).rejects.toMatchObject({
      code: 'secret_invalid_master_key'
    });
    await expect(new SecretsAccess(new FakeProvider('locked')).bootstrap()).rejects.toMatchObject({
      code: 'secret_key_locked'
    });
  });
});

/** Records what an interrupted host write would leave: intent, no material. */
class InterruptingProvider extends FakeProvider {
  failRotate = false;
  async rotate(next: MasterKeyMaterial): Promise<void> {
    if (!this.failRotate) return super.rotate(next);
    this.retiredIds = [...this.retiredIds, next.keyId];
    throw new Error('host keychain write interrupted');
  }
}

const keyB64 = (m: MasterKeyMaterial) => Buffer.from(m.key).toString('base64');

describe('data: personal local secrets interruption (I10)', () => {
  it('an interrupted bootstrap stays fail-closed and explainable, and a retry recovers', async () => {
    const provider = new InterruptingProvider('missing');
    provider.failRotate = true;
    const access = new SecretsAccess(provider);
    await expect(access.bootstrap()).rejects.toThrow('host keychain write interrupted');
    // The half-written host state: the intended slot id is recorded but no
    // material ever landed, so nothing is usable — the old/new activation
    // question has a single answer: there is no key.
    await expect(provider.state()).resolves.toBe('missing');
    await expect(access.box()).rejects.toMatchObject({ code: 'secret_key_missing' });
    await expect(provider.historical(provider.retiredIds[0]!)).resolves.toBeNull();
    // Retry once the host write path is healthy: provisioning succeeds and
    // the capability round-trips.
    provider.failRotate = false;
    const provisioned = await access.bootstrap();
    expect(provisioned.key.byteLength).toBe(32);
    const sealed = await access.seal('after-interruption-recovery');
    expect(await access.unseal(sealed)).toBe('after-interruption-recovery');
  });

  it('an interrupted host rotation with an active key never strands this process between keyrings', async () => {
    const active = material();
    const provider = new InterruptingProvider('available', active);
    const access = new SecretsAccess(provider);
    const before = await access.seal('sealed-before-host-rotation');
    // The host attempts a rotation and dies midway.
    provider.failRotate = true;
    await expect(
      provider.rotate({ keyId: 'next-intent', key: new Uint8Array(randomBytes(32)) })
    ).rejects.toThrow('host keychain write interrupted');
    access.refresh();
    // The keyring this process rebuilds is exactly the still-active key: the
    // old rows stay readable and new writes stay consistent — never a
    // half-switched keyring that would strand rows.
    expect(await access.unseal(before)).toBe('sealed-before-host-rotation');
    const after = await access.seal('sealed-after-failed-host-rotation');
    expect(await access.unseal(after)).toBe('sealed-after-failed-host-rotation');
    expect((await access.box()).activeKeyId).toBe(active.keyId);
  });

  it('a half-applied row rotation is explainable per row and converges on retry', async () => {
    const oldKey = material();
    const newKey = material();
    const legacy = new SecretsBox({ masterKey: keyB64(oldKey) });
    const r1 = await legacy.encrypt('row-one');
    const r2 = await legacy.encrypt('row-two');
    // Post-host-rotation state: new key active, old key readable in the window.
    const provider = new FakeProvider('available', newKey, [oldKey]);
    provider.retiredIds = [oldKey.keyId];
    const access = new SecretsAccess(provider);
    // The apply step crashed after re-encrypting only r1 (the caller's own
    // write died between rows). Every row's state is still explainable.
    const first = await access.prepareRotation([
      { storage: 'credentials', locator: 'r1', ciphertext: r1 }
    ]);
    const appliedR1 = first[0]!.ciphertext;
    const box = await access.box();
    const infoR1 = box.decryptWithKeyInfo(appliedR1);
    expect(infoR1.needsReencryption).toBe(false);
    expect(box.decryptWithKeyInfo(r2).needsReencryption).toBe(true);
    expect(box.decryptWithKeyInfo(r2).keyId).toBe(oldKey.keyId);
    // Retrying the remaining rows converges the whole set under the active key.
    const second = await access.prepareRotation([
      { storage: 'credentials', locator: 'r2', ciphertext: r2 }
    ]);
    expect(box.decryptWithKeyInfo(second[0]!.ciphertext).needsReencryption).toBe(false);
    expect(await access.sealedByActiveKey(appliedR1)).toBe(true);
    expect(await access.sealedByActiveKey(second[0]!.ciphertext)).toBe(true);
    // Plaintext survives the whole interrupted window unchanged.
    expect(await access.unseal(appliedR1)).toBe('row-one');
    expect(await access.unseal(second[0]!.ciphertext)).toBe('row-two');
  });

  it('prepareRotation is all-or-nothing and the aborted batch touches nothing', async () => {
    const active = material();
    const stranger = material();
    const strangerBox = new SecretsBox({ masterKey: keyB64(stranger) });
    const good = new SecretsBox({ masterKey: keyB64(active) });
    const goodRow = await good.encrypt('good-row');
    const foreignRow = await strangerBox.encrypt('not-ours');
    const access = new SecretsAccess(new FakeProvider('available', active));
    const records: RotationRecord[] = [
      { storage: 'credentials', locator: 'good', ciphertext: goodRow },
      { storage: 'credentials', locator: 'foreign', ciphertext: foreignRow }
    ];
    await expect(access.prepareRotation(records)).rejects.toMatchObject({
      code: 'secret_decrypt_failed'
    });
    // The good row is exactly as it was — no partial preparation happened.
    expect(await access.unseal(goodRow)).toBe('good-row');
  });

  it('leaks no key material or plaintext into rotation metadata, errors or envelopes', async () => {
    const active = material();
    const retired = material();
    const legacy = new SecretsBox({ masterKey: keyB64(retired) });
    const oldRow = await legacy.encrypt('secret-import-payload');
    const provider = new FakeProvider('available', active, [retired]);
    provider.retiredIds = [retired.keyId];
    const access = new SecretsAccess(provider);
    const prepared = await access.prepareRotation([
      { storage: 'credentials', locator: 'import-1', ciphertext: oldRow }
    ]);
    const serialized = JSON.stringify(prepared);
    // The apply queue carries ciphertexts and slot ids only.
    expect(serialized).not.toContain('secret-import-payload');
    expect(serialized).not.toContain(keyB64(active));
    expect(serialized).not.toContain(keyB64(retired));
    // Envelopes never embed key material.
    const sealed = await access.seal('secret-import-payload');
    expect(Buffer.from(sealed, 'base64').includes(Buffer.from(active.key))).toBe(false);
    // Decrypt failures name slots, never material or plaintext.
    const stranger = new SecretsBox({ masterKey: keyB64(material()) });
    const failure = await access.unseal(await stranger.encrypt('never-readable')).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(SecretsError);
    const message = (failure as SecretsError).message;
    expect(message).not.toContain(keyB64(active));
    expect(message).not.toContain(keyB64(retired));
    expect(message).not.toContain('never-readable');
    // Key ids are hash derivations, never the material.
    const box = await access.box();
    expect(box.activeKeyId).toMatch(/^[0-9a-f]{16}$/);
    expect(box.activeKeyId).not.toContain(keyB64(active));
  });

  it('rebuilds the cached keyring when retiredKeyIds changes under the same active key', async () => {
    const oldKey = material();
    const activeKey = material();
    const legacy = new SecretsBox({ masterKey: keyB64(oldKey) });
    const oldCiphertext = legacy.encrypt('retired-secret');
    const provider = new FakeProvider('available', activeKey, [oldKey]);
    provider.retiredIds = [oldKey.keyId];
    const access = new SecretsAccess(provider);

    expect(await access.unseal(oldCiphertext)).toBe('retired-secret');

    // Host retires the old key after migration finishes while activeKey stays unchanged.
    provider.retiredIds = [];
    await expect(access.unseal(oldCiphertext)).rejects.toMatchObject({
      code: 'secret_decrypt_failed'
    });
  });

  it('deduplicates duplicate retiredKeyIds before calling provider.historical()', async () => {
    const oldKey = material();
    const activeKey = material();
    const provider = new FakeProvider('available', activeKey, [oldKey]);
    provider.retiredIds = [oldKey.keyId, oldKey.keyId, activeKey.keyId];
    let historicalCalls = 0;
    const origHistorical = provider.historical.bind(provider);
    provider.historical = async (keyId: string) => {
      historicalCalls += 1;
      return origHistorical(keyId);
    };
    const access = new SecretsAccess(provider);
    await access.box();
    expect(historicalCalls).toBe(1);
  });
});
