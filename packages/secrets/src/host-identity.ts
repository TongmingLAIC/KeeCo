/**
 * Trusted host identity allocation (goal: 与 A05 实现桌面/移动/设备的系统密钥及
 * 受信宿主 ID 分配).
 *
 * A "host" is one installation of the local data authority (desktop, mobile
 * device, IoT device) holding one active master key. Its hostId is
 * **derived deterministically from the active master key material** —
 * allocation is idempotent, needs no registry row, and a fresh key implies a
 * fresh host identity (rotation mints a new hostId; prior ones stay queryable
 * via historical(), mirroring SecretsBox keyring semantics).
 *
 * The hostId is an identifier, NOT a credential (不把 UUID 当凭据): presenting
 * it grants nothing. Proof of actually holding the master key is the witness —
 * the challenge sealed under the key with domain-separated AAD, verified by
 * the same authenticated-encryption path SecretsBox uses for rows.
 *
 * Portable closure: this module must stay importable from non-Node hosts via
 * the `./portable` barrel — it may only import crypto-port/errors/secrets-box
 * (all zero-Node) and must take its crypto capability via constructor
 * injection or the process default registry.
 */

import { SecretsError } from './errors.js';
import { type SecretsCrypto, assertSecretsCryptoShape, concatBytes, toHex } from './crypto-port.js';
import { SecretsBox, requireDefaultSecretsCrypto, type SecretsBoxOptions } from './secrets-box.js';

/** Domain-separation label; changing it re-mints every hostId. */
export const HOST_IDENTITY_DOMAIN = 'keeco/host-identity/v1';

const KEY_SIZE = 32;
const HOST_ID_PREFIX = 'h1_';

export interface HostIdentityInfo {
  /** Stable per-master-key host identifier (`h1_` + 64 hex chars). */
  hostId: string;
  /** Keyring slot the id was derived from (matches SecretsBox keyIds). */
  keyId: string;
}

export interface HostWitness {
  hostId: string;
  keyId: string;
  /** base64(nonce||ct||tag): the challenge sealed under that key. */
  witness: string;
}

export type HostWitnessVerdict = 'verified' | 'unknown_host' | 'rejected';

interface HostKeyMaterial {
  keyId: string;
  raw: Uint8Array;
}

function decodeHostMasterKey(crypto: SecretsCrypto, encoded: string, label: string): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = crypto.base64Decode(encoded);
  } catch {
    throw new SecretsError(
      'secret_invalid_master_key',
      `${label} 必须是恰好 ${KEY_SIZE} 字节的标准 base64`
    );
  }
  if (raw.length !== KEY_SIZE) {
    throw new SecretsError(
      'secret_invalid_master_key',
      `${label} 必须是恰好 ${KEY_SIZE} 字节的标准 base64`
    );
  }
  return raw;
}

function keyIdOfMaterial(crypto: SecretsCrypto, raw: Uint8Array): string {
  return toHex(crypto.sha256(raw)).slice(0, 16);
}

/**
 * Deterministic hostId derivation: sha256 over (domain label || 0x00 || key
 * material). The key bytes sit at the END of the hash input, which keeps the
 * construction out of SHA-256 length-extension reach; the label keeps it
 * disjoint from keyIdOf and every other digest use.
 */
export function deriveHostId(crypto: SecretsCrypto, rawKeyMaterial: Uint8Array): string {
  assertSecretsCryptoShape(crypto);
  if (!(rawKeyMaterial instanceof Uint8Array) || rawKeyMaterial.length !== KEY_SIZE) {
    throw new SecretsError('secret_invalid_master_key', `宿主身份需要恰好 ${KEY_SIZE} 字节密钥`);
  }
  const domain = crypto.utf8Encode(HOST_IDENTITY_DOMAIN);
  const separator = new Uint8Array([0]);
  return HOST_ID_PREFIX + toHex(crypto.sha256(concatBytes([domain, separator, rawKeyMaterial])));
}

function infoOfMaterial(crypto: SecretsCrypto, material: HostKeyMaterial): HostIdentityInfo {
  return { hostId: deriveHostId(crypto, material.raw), keyId: material.keyId };
}

/**
 * Allocates/derives the trusted host identity for one keyring.
 *
 * Construct with the SAME encoded key options the host hands to SecretsBox
 * (A05's host bridge reads them through its HostMasterKeyProvider state), so
 * identity and encryption always agree on which key is active. No dev
 * fallback: a host without a master key has no identity — callers surface the
 * fail-closed SecretsError instead of minting an ephemeral id.
 */
export class TrustedHostIdentity {
  private readonly crypto: SecretsCrypto;
  private readonly materials: HostKeyMaterial[];
  private readonly box: SecretsBox;

  constructor(
    options: Pick<SecretsBoxOptions, 'masterKey' | 'previousMasterKeys'>,
    crypto?: SecretsCrypto
  ) {
    this.crypto = crypto ?? requireDefaultSecretsCrypto();
    if (options.masterKey === undefined) {
      throw new SecretsError(
        'secret_key_missing',
        'TrustedHostIdentity 需要已配置的主密钥；没有密钥的宿主没有身份。'
      );
    }
    const active = decodeHostMasterKey(this.crypto, options.masterKey, 'masterKey');
    this.materials = [{ keyId: keyIdOfMaterial(this.crypto, active), raw: active }];
    const seen = new Set([this.materials[0]!.keyId]);
    (options.previousMasterKeys ?? []).forEach((encoded, index) => {
      const raw = decodeHostMasterKey(this.crypto, encoded, `previousMasterKeys[${index}]`);
      const keyId = keyIdOfMaterial(this.crypto, raw);
      if (seen.has(keyId)) return;
      seen.add(keyId);
      this.materials.push({ keyId, raw });
    });
    this.box = new SecretsBox(
      {
        masterKey: options.masterKey,
        ...(options.previousMasterKeys ? { previousMasterKeys: options.previousMasterKeys } : {})
      },
      this.crypto
    );
  }

  /** Identity of the current active master key. */
  current(): HostIdentityInfo {
    return infoOfMaterial(this.crypto, this.materials[0]!);
  }

  /** Identities of retired keys (after rotation), oldest last. */
  historical(): HostIdentityInfo[] {
    return this.materials.slice(1).map((material) => infoOfMaterial(this.crypto, material));
  }

  private materialFor(keyId: string): HostKeyMaterial | undefined {
    return this.materials.find((material) => material.keyId === keyId);
  }

  /**
   * Seals the challenge under the active key with domain-separated AAD, so a
   * witness blob can never be replayed as (or confused with) a row ciphertext.
   */
  issueWitness(challenge: string): HostWitness {
    if (typeof challenge !== 'string' || challenge.length === 0) {
      throw new SecretsError('secret_invalid_challenge', '宿主见证需要非空挑战字符串。');
    }
    const info = this.current();
    const aad = this.witnessAad();
    return { hostId: info.hostId, keyId: info.keyId, witness: this.box.encrypt(challenge, aad) };
  }

  /**
   * Verifies a witness against this keyring:
   * - `verified` — the blob authenticates under the claimed key and the
   *   challenge matches, and the claimed hostId really derives from that key;
   * - `unknown_host` — the claimed key is not in this keyring at all;
   * - `rejected` — anything else (tamper, wrong challenge, hostId forgery).
   * Possession of a retired key still proves that historical host identity
   * existed; how much that is worth is the caller's policy, not ours.
   */
  verifyWitness(challenge: string, witness: HostWitness): HostWitnessVerdict {
    if (typeof challenge !== 'string' || challenge.length === 0) {
      throw new SecretsError('secret_invalid_challenge', '宿主见证需要非空挑战字符串。');
    }
    const material = this.materialFor(witness.keyId ?? '');
    if (!material) return 'unknown_host';
    if (witness.hostId !== deriveHostId(this.crypto, material.raw)) return 'rejected';
    let plaintext: string;
    let authenticatedKeyId: string;
    try {
      const info = this.box.decryptWithKeyInfo(witness.witness, this.witnessAad());
      plaintext = info.plaintext;
      authenticatedKeyId = info.keyId;
    } catch {
      return 'rejected';
    }
    // The blob must authenticate under the very slot the witness claims —
    // never a different key of the same keyring.
    if (authenticatedKeyId !== witness.keyId) return 'rejected';
    return plaintext === challenge ? 'verified' : 'rejected';
  }

  private witnessAad(): Uint8Array {
    return this.crypto.utf8Encode(`${HOST_IDENTITY_DOMAIN}:witness`);
  }
}
