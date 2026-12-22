import { SecretsError } from './errors.js';
import { toHex, type SecretsCrypto } from './crypto-port.js';
import {
  SecretsBox,
  prepareRotation,
  requireDefaultSecretsCrypto,
  type PreparedRotation,
  type RotationRecord
} from './secrets-box.js';

/**
 * Neutral host master-key port (T03 domain slice; shape frozen in
 * `.local/edge-cloud-agents/interfaces.md` §3).
 *
 * Local assemblies must not invent their own key storage and must not call an
 * Electron/cloud SDK from package code: the desktop host implements this
 * interface over the OS credential store, and every other consumer — SecretsBox
 * construction, rotation, recovery gating — goes through SecretsAccess below.
 * Master-key material never reaches the renderer, argv, logs or dataRoot.
 *
 * E 批/EC-07: this module is platform-neutral — key-id derivation and
 * bootstrap randomness go through an injected `SecretsCrypto` capability
 * (`options.crypto`, defaulting to the registered process default; the Node
 * barrel installs `nodeSecretsCrypto`). It imports the box implementation
 * directly from secrets-box.js, so no Node module loads on this path and the
 * old barrel cycle is gone.
 */

export type MasterKeyState = 'available' | 'locked' | 'missing' | 'unsupported';

/** One keyring slot: stable id + exactly 32 bytes of key material. */
export interface MasterKeyMaterial {
  readonly keyId: string;
  readonly key: Uint8Array;
}

/**
 * The OS-bridge port implemented by the desktop host. `state()` is cheap and
 * side-effect free (capability gating, H03/H16); `current()` fails closed with
 * SecretsError when not available — never a silent dev-key or plaintext
 * fallback. `historical()` keeps a rotation window readable until the old key
 * is fully retired.
 */
export interface HostMasterKeyProvider {
  /** Provider identity for logs and status surfaces (e.g. 'os-keychain'). */
  readonly id?: string;
  state(): Promise<MasterKeyState>;
  /** Only legal in 'available' state; locked/missing/unsupported throw SecretsError. */
  current(): Promise<MasterKeyMaterial>;
  /** Old slot lookup during a rotation window; null when fully retired/unknown. */
  historical(keyId: string): Promise<MasterKeyMaterial | null>;
  /** Optional rotation: guarantee old+new coexist BEFORE ciphertexts migrate. */
  rotate?(next: MasterKeyMaterial): Promise<void>;
  /**
   * A02 additive proposal (kept optional; see mailbox): enumerate retired key
   * ids so SecretsAccess can widen its keyring for the rotation window.
   * Without it, decryption still works for the current key and for slots this
   * process has already seen, but freshly-rotated old rows may miss until the
   * host migrates them.
   */
  retiredKeyIds?(): Promise<readonly string[]>;
}

export interface SecretsAccessOptions {
  /**
   * When a ciphertext authenticates under no keyring slot (default true),
   * rebuild the keyring from the provider once and retry: another holder of
   * the provider may have completed a rotation this process has not seen.
   */
  readonly refreshOnMiss?: boolean;
  /** E 批: platform crypto capability; defaults to the registered default. */
  readonly crypto?: SecretsCrypto;
}

const KEY_SIZE = 32;

/** Domain key id for material: sha256 prefix, matching SecretsBox keyring ids. */
function keyIdOf(crypto: SecretsCrypto, key: Uint8Array): string {
  return toHex(crypto.sha256(key)).slice(0, 16);
}

function requireMaterial(material: MasterKeyMaterial): MasterKeyMaterial {
  if (!(material.key instanceof Uint8Array) || material.key.byteLength !== KEY_SIZE)
    throw new SecretsError(
      'secret_invalid_master_key',
      `Host master key '${material.keyId}' must be exactly ${KEY_SIZE} bytes`
    );
  return material;
}

/**
 * Fail-closed facade over a HostMasterKeyProvider: sealing and unsealing
 * require an available provider, and there is no dev-key or plaintext fallback
 * on this path (the SecretsBox dev fallback stays an explicit construction-time
 * opt-in in tests only). Locked/missing surface as typed SecretsError codes so
 * the local assembly can block the capability instead of degrading it.
 */
export class SecretsAccess {
  private cache:
    { keyId: string; keyDigest: string; retiredKeyIdsKey: string; box: SecretsBox } | undefined;
  private generation = 0;
  private queued: Promise<SecretsBox> | undefined;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly provider: HostMasterKeyProvider,
    private readonly options: SecretsAccessOptions = {}
  ) {}

  private get label(): string {
    return this.provider.id ?? 'host-master-key';
  }

  /** Resolved lazily so state()/refresh() never need a crypto capability. */
  private get crypto(): SecretsCrypto {
    return this.options.crypto ?? requireDefaultSecretsCrypto();
  }

  async state(): Promise<MasterKeyState> {
    return this.provider.state();
  }

  /** Drops the cached keyring; the next box() re-reads the provider. */
  refresh(): void {
    this.cache = undefined;
    this.generation++;
  }

  /** Current SecretsBox, or a typed fail-closed SecretsError when unusable. */
  box(): Promise<SecretsBox> {
    if (!this.queued) {
      this.queued = this.tail.then(async () => {
        // Anyone arriving after the vault read starts needs a new lock and key check.
        this.queued = undefined;
        let generation: number;
        let ring: { keyId: string; keyDigest: string; retiredKeyIdsKey: string; box: SecretsBox };
        do {
          generation = this.generation;
          ring = await this.readRing();
        } while (generation !== this.generation);
        this.cache = ring;
        return ring.box;
      });
      this.tail = this.queued.then(
        () => undefined,
        () => undefined
      );
    }
    return this.queued;
  }

  private async readRing() {
    const state = await this.provider.state();
    if (state !== 'available') {
      const code =
        state === 'locked'
          ? 'secret_key_locked'
          : state === 'missing'
            ? 'secret_key_missing'
            : 'secret_key_unsupported';
      throw new SecretsError(code, `Host master key provider '${this.label}' is ${state}`);
    }
    const active = requireMaterial(await this.provider.current());
    const keyDigest = toHex(this.crypto.sha256(active.key));
    const uniqueRetiredIds: string[] = [];
    if (this.provider.retiredKeyIds) {
      const seenIds = new Set([active.keyId]);
      for (const keyId of await this.provider.retiredKeyIds()) {
        if (seenIds.has(keyId)) continue;
        seenIds.add(keyId);
        uniqueRetiredIds.push(keyId);
      }
    }
    const retiredKeyIdsKey = JSON.stringify(uniqueRetiredIds);
    if (
      this.cache &&
      this.cache.keyId === active.keyId &&
      this.cache.keyDigest === keyDigest &&
      this.cache.retiredKeyIdsKey === retiredKeyIdsKey
    )
      return this.cache;
    const retired: string[] = [];
    for (const keyId of uniqueRetiredIds) {
      const material = await this.provider.historical(keyId);
      if (material) {
        requireMaterial(material);
        retired.push(this.crypto.base64Encode(material.key));
      }
    }
    let box: SecretsBox;
    try {
      box = new SecretsBox(
        {
          masterKey: this.crypto.base64Encode(active.key),
          previousMasterKeys: retired
        },
        this.crypto
      );
    } catch (error) {
      // requireMaterial already screened both providers' outputs; anything
      // else here is a SecretsError from the box about material shape.
      if (error instanceof SecretsError) throw error;
      throw new SecretsError('secret_key_unavailable', String(error));
    }
    return { keyId: active.keyId, keyDigest, retiredKeyIdsKey, box };
  }

  async seal(plaintext: string, aad?: Uint8Array): Promise<string> {
    return (await this.box()).encrypt(plaintext, aad);
  }

  async unseal(ciphertext: string, aad?: Uint8Array): Promise<string> {
    const attempt = async (): Promise<string> => (await this.box()).decrypt(ciphertext, aad);
    try {
      return await attempt();
    } catch (error) {
      if (
        error instanceof SecretsError &&
        error.code === 'secret_decrypt_failed' &&
        this.options.refreshOnMiss !== false
      ) {
        // One bounded retry after re-reading the provider's keyring: never a
        // loop, and never a fallback — the second miss propagates unchanged.
        this.refresh();
        return await attempt();
      }
      throw error;
    }
  }

  /** Cheap "already under the active key" gate without exposing plaintext. */
  async sealedByActiveKey(ciphertext: string, aad?: Uint8Array): Promise<boolean> {
    return (await this.box()).sealedByActiveKey(ciphertext, aad);
  }

  /** Two-phase rotation over the current keyring (all-or-nothing). */
  async prepareRotation(records: readonly RotationRecord[]): Promise<PreparedRotation[]> {
    return prepareRotation(await this.box(), records);
  }

  /**
   * First-run provisioning: generates fresh 32-byte material, computes its
   * domain keyId and hands both to the provider via rotate() — with no
   * predecessor there is nothing to keep readable, so rotate degenerates to
   * "store the first key". Only legal when the provider reports 'missing';
   * never overwrites, never falls back to dev material.
   */
  async bootstrap(): Promise<MasterKeyMaterial> {
    const state = await this.provider.state();
    if (state === 'unsupported')
      throw new SecretsError(
        'secret_key_unsupported',
        `Host master key provider '${this.label}' cannot store keys on this host`
      );
    if (state === 'locked')
      throw new SecretsError(
        'secret_key_locked',
        `Host master key provider '${this.label}' is locked; unlock before provisioning`
      );
    if (state === 'available')
      throw new SecretsError(
        'secret_invalid_master_key',
        `Host master key provider '${this.label}' already has a key`
      );
    if (!this.provider.rotate)
      throw new SecretsError(
        'secret_key_unsupported',
        `Host master key provider '${this.label}' does not support provisioning`
      );
    const key = this.crypto.randomBytes(KEY_SIZE);
    const material: MasterKeyMaterial = { keyId: keyIdOf(this.crypto, key), key };
    await this.provider.rotate(material);
    this.refresh();
    return material;
  }
}
