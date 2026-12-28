import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import {
  nodeHelloMaterial,
  nodeHelloOkMaterial,
  NODE_PROTOCOL_VERSION,
  type NodeCredentialClaims
} from '@keeco/interaction-contracts';

/**
 * Pairing and node credentials — design §14 (WP10 steps 1–2).
 *
 * The pairing code and the node credential are SEPARATE secrets: the code is
 * short-lived, single-use and human-carried (the account side proves
 * ownership by consuming it); the credential is a long-lived symmetric
 * secret, revocable, stored control-plane side under a retrievable-secret
 * store (design: verified tokens keep digests; recoverable secrets use
 * authenticated encryption / the system keychain — in-memory by default, a
 * production-wired port otherwise). Pairing confirms one capability scope
 * and nothing more — model config, files and memories are never auto-synced.
 * Local in-process/same-machine Helper paths do not pass through here at all
 * (install/private IPC trust); this module is the remote path only.
 *
 * Durability (WP10 persistence slice): mutation methods persist through a
 * PairingStore BEFORE the in-memory cache changes, so a control-plane crash
 * can never resurrect a consumed pairing code or a revoked credential. The
 * in-memory maps remain the synchronous read path — verifyPossession and
 * credentialSecret stay sync because envelope minting is hot — hydrated once
 * at boot by hydrate(). Single-writer assumption: one PairingAuthority per
 * authority domain (the composition root owns it), matching the one-dispatch
 * -authority-per-lease discipline the run ledger already enforces.
 */

const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** HMAC-SHA256 hex proof over canonical material under a credential secret. */
export function computeDelegationProof(secret: string, material: string): string {
  return createHmac('sha256', secret).update(material).digest('hex');
}

/** Constant-time equality for hex-encoded HMAC proofs; rejects malformed/non-hex inputs without throwing. */
export function hexProofsEqual(expected: string, actual: string): boolean {
  if (
    typeof expected !== 'string' ||
    typeof actual !== 'string' ||
    expected.length !== actual.length ||
    !/^[0-9a-f]+$/i.test(actual)
  )
    return false;
  const expectedBytes = Buffer.from(expected, 'hex');
  const actualBytes = Buffer.from(actual, 'hex');
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

/**
 * Node-side hello proof: possession of the credential secret over a fresh
 * per-connection nonce (design §14 mutual identity confirmation).
 */
export function computeHelloProof(
  secret: string,
  input: { nodeId: string; nonce: string }
): string {
  return computeDelegationProof(
    secret,
    nodeHelloMaterial({
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: input.nodeId,
      nonce: input.nonce
    })
  );
}

/**
 * Control-plane side of the same handshake: answer the node's nonce under the
 * shared secret so the node knows the control plane holds it too, and binds
 * the authority domain it is about to speak for.
 */
export function computeHelloOkProof(
  secret: string,
  input: { nodeId: string; nonce: string }
): string {
  return computeDelegationProof(
    secret,
    nodeHelloOkMaterial({
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: input.nodeId,
      nonce: input.nonce
    })
  );
}

export interface PairingIssue {
  /** The account and reused device identity the credential is scoped to. */
  accountId: string;
  deviceId: string;
  kinds: NodeCredentialClaims['kinds'];
  providers: NodeCredentialClaims['providers'];
  authorityDomain: string;
  ttlMs: number;
  now: number;
}

export interface IssuedCredential {
  claims: NodeCredentialClaims;
  /** Handed to the node once; control plane retains it only via the secret store. */
  secret: string;
}

/**
 * Retrievable credential secrets. Production wires an encrypted store or the
 * system keychain; the default keeps them in memory.
 */
export interface CredentialSecretStore {
  save(nodeId: string, secret: string): void;
  load(nodeId: string): string | null;
}

export class InMemoryCredentialSecretStore implements CredentialSecretStore {
  private readonly secrets = new Map<string, string>();
  save(nodeId: string, secret: string): void {
    this.secrets.set(nodeId, secret);
  }
  load(nodeId: string): string | null {
    return this.secrets.get(nodeId) ?? null;
  }
}

export type HandshakeRefusal =
  | 'pairing_mismatch'
  | 'pairing_expired'
  | 'node_id_conflict'
  | 'credential_unknown'
  | 'credential_revoked';

export interface StoredCredentialRecord {
  readonly claims: NodeCredentialClaims;
  readonly secretDigest: string;
  readonly revokedAt: number | null;
  readonly revocationReason: string | null;
}

export interface PairingChallengeRecord {
  readonly digest: string;
  readonly expiresMs: number;
  readonly issue: PairingIssue;
}

/**
 * Durable pairing state (WP10 persistence): challenges and credentials.
 * consumeChallenge is single-use and atomic in the implementation — the row
 * (matched or not) is gone after the call, expired rows included; expiry
 * itself stays the authority's judgement so refusal reasons stay precise.
 * The store also owns credential-secret sealing: it receives the PLAINTEXT
 * secret on save and returns it on openSealedSecret — a PG store seals with
 * AEAD under the deployment master key, the memory store passes it through.
 * The plaintext never appears in any durable row.
 */
export interface PairingStore {
  saveChallenge(record: PairingChallengeRecord): Promise<void>;
  /** Delete-on-sight the challenge matching the digest; null when none ever matched. */
  consumeChallenge(digest: string): Promise<PairingChallengeRecord | null>;
  /** Insert a new credential atomically; false when nodeId already exists (never overwrites). */
  saveCredential(record: StoredCredentialRecord, secret: string): Promise<boolean>;
  getCredential(nodeId: string): Promise<StoredCredentialRecord | null>;
  /** Patch claims/revocation on an existing record; false when the node is unknown. */
  updateCredential(
    nodeId: string,
    patch: {
      claims?: NodeCredentialClaims;
      revokedAt?: number | null;
      revocationReason?: string | null;
    }
  ): Promise<boolean>;
  /** Credentials of one account (revoked included — the epoch needs them). */
  listCredentialsByAccount(accountId: string): Promise<StoredCredentialRecord[]>;
  /** Every credential, any account — hydrate() at boot; revoked included. */
  listCredentials(): Promise<StoredCredentialRecord[]>;
  /** The node's plaintext credential secret, unsealed; null when unknown. */
  openSealedSecret(nodeId: string): Promise<string | null>;
}

/** Process-local PairingStore — the honest default; a restart forgets pairing. */
export class InMemoryPairingStore implements PairingStore {
  private readonly challenges = new Map<string, PairingChallengeRecord>();
  private readonly credentials = new Map<string, StoredCredentialRecord>();
  private readonly secrets = new Map<string, string>();

  async saveChallenge(record: PairingChallengeRecord): Promise<void> {
    this.challenges.set('pairing_' + record.digest, record);
  }
  async consumeChallenge(digest: string): Promise<PairingChallengeRecord | null> {
    const id = 'pairing_' + digest;
    const record = this.challenges.get(id) ?? null;
    if (record !== null) this.challenges.delete(id);
    return record;
  }
  async saveCredential(record: StoredCredentialRecord, secret: string): Promise<boolean> {
    if (this.credentials.has(record.claims.nodeId)) return false;
    this.credentials.set(record.claims.nodeId, record);
    this.secrets.set(record.claims.nodeId, secret);
    return true;
  }
  async getCredential(nodeId: string): Promise<StoredCredentialRecord | null> {
    return this.credentials.get(nodeId) ?? null;
  }
  async updateCredential(
    nodeId: string,
    patch: {
      claims?: NodeCredentialClaims;
      revokedAt?: number | null;
      revocationReason?: string | null;
    }
  ): Promise<boolean> {
    const current = this.credentials.get(nodeId);
    if (!current) return false;
    this.credentials.set(nodeId, {
      claims: patch.claims ?? current.claims,
      secretDigest: current.secretDigest,
      revokedAt: patch.revokedAt !== undefined ? patch.revokedAt : current.revokedAt,
      revocationReason:
        patch.revocationReason !== undefined ? patch.revocationReason : current.revocationReason
    });
    return true;
  }
  async listCredentialsByAccount(accountId: string): Promise<StoredCredentialRecord[]> {
    return [...this.credentials.values()].filter((record) => record.claims.accountId === accountId);
  }
  async listCredentials(): Promise<StoredCredentialRecord[]> {
    return [...this.credentials.values()];
  }
  async openSealedSecret(nodeId: string): Promise<string | null> {
    return this.secrets.get(nodeId) ?? null;
  }
}

/**
 * Control-plane side: issue/consume single-use pairing codes, issue and
 * revoke node credentials, verify possession by digest + HMAC challenge.
 */
export class PairingAuthority {
  private readonly credentials = new Map<string, StoredCredentialRecord>();
  private readonly nodesByAccount = new Map<string, Set<string>>();
  private readonly secrets: CredentialSecretStore;
  private readonly store: PairingStore;

  constructor(
    secrets: CredentialSecretStore = new InMemoryCredentialSecretStore(),
    store: PairingStore = new InMemoryPairingStore()
  ) {
    this.secrets = secrets;
    this.store = store;
  }

  /**
   * Rehydrate the synchronous read cache from the durable store at boot:
   * credentials (claims/revocations) plus unsealed possession secrets. After
   * hydrate, the in-memory maps are the process's read truth — single writer.
   */
  async hydrate(): Promise<void> {
    for (const record of await this.store.listCredentials()) {
      this.credentials.set(record.claims.nodeId, record);
      const owned = this.nodesByAccount.get(record.claims.accountId) ?? new Set<string>();
      owned.add(record.claims.nodeId);
      this.nodesByAccount.set(record.claims.accountId, owned);
      // One unreadable sealed secret (tampered row, retired master key) must
      // not take the whole fleet's boot down: the record stays, the secret
      // stays absent, and that node alone fails closed as credential_unknown.
      try {
        const secret = await this.store.openSealedSecret(record.claims.nodeId);
        if (secret !== null) this.secrets.save(record.claims.nodeId, secret);
      } catch {
        /* fail closed for this node only */
      }
    }
  }

  async issuePairing(input: PairingIssue): Promise<{ code: string; expiresMs: number }> {
    if (!Number.isFinite(input.now) || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0)
      throw new Error('pairing issue requires finite now and positive ttlMs');
    const bytes = randomBytes(8);
    let code = '';
    for (const byte of bytes) code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length]!;
    const record: PairingChallengeRecord = {
      digest: sha256Hex(code),
      expiresMs: input.now + input.ttlMs,
      issue: input
    };
    // The durable store is the single-use gate; no in-memory challenge copy.
    await this.store.saveChallenge(record);
    return { code, expiresMs: record.expiresMs };
  }

  /**
   * The node presents its identity; the account side has already entered the
   * code. Success issues a revocable credential scoped to exactly the
   * pairing-confirmed claims — never wider. Codes are single-use: an
   * expired code is purged on sight, a matched code is consumed.
   */
  async consumePairing(input: {
    code: string;
    nodeId: string;
    now: number;
  }): Promise<
    | { status: 'issued'; credential: IssuedCredential }
    | { status: 'refused'; reason: HandshakeRefusal }
  > {
    const record = await this.store.consumeChallenge(sha256Hex(input.code));
    if (record === null) return { status: 'refused', reason: 'pairing_mismatch' };
    if (
      !Number.isFinite(record.expiresMs) ||
      !Number.isFinite(input.now) ||
      record.expiresMs < input.now
    )
      return { status: 'refused', reason: 'pairing_expired' };
    const claims: NodeCredentialClaims = {
      nodeId: input.nodeId,
      accountId: record.issue.accountId,
      deviceId: record.issue.deviceId,
      kinds: record.issue.kinds,
      providers: record.issue.providers,
      authorityDomain: record.issue.authorityDomain
    };
    const secret = randomBytes(32).toString('base64');
    const stored: StoredCredentialRecord = {
      claims,
      secretDigest: sha256Hex(secret),
      revokedAt: null,
      revocationReason: null
    };
    if (this.credentials.has(input.nodeId))
      return { status: 'refused', reason: 'node_id_conflict' };
    // Durable first: a node holding a secret the store never recorded could
    // never re-authenticate after a restart (revocation-by-crash), and an
    // existing nodeId (foreign, active, or revoked) must never be overwritten.
    if (!(await this.store.saveCredential(stored, secret)))
      return { status: 'refused', reason: 'node_id_conflict' };
    this.secrets.save(input.nodeId, secret);
    this.credentials.set(input.nodeId, stored);
    const owned = this.nodesByAccount.get(claims.accountId) ?? new Set<string>();
    owned.add(input.nodeId);
    this.nodesByAccount.set(claims.accountId, owned);
    return { status: 'issued', credential: { claims, secret } };
  }

  async revoke(input: { nodeId: string; reason: string; now: number }): Promise<boolean> {
    if (
      !(await this.store.updateCredential(input.nodeId, {
        revokedAt: input.now,
        revocationReason: input.reason
      }))
    )
      return false;
    const record = this.credentials.get(input.nodeId);
    if (record)
      this.credentials.set(input.nodeId, {
        ...record,
        revokedAt: input.now,
        revocationReason: input.reason
      });
    return true;
  }

  /** Narrow a live credential's scope (capability narrowing mid-stream). */
  async narrowScope(input: {
    nodeId: string;
    accountId: string;
    deviceId: string;
    kinds: NodeCredentialClaims['kinds'];
    providers: NodeCredentialClaims['providers'];
    authorityDomain: string;
  }): Promise<NodeCredentialClaims | null> {
    const record = this.credentials.get(input.nodeId);
    if (!record || record.revokedAt !== null) return null;
    if (record.claims.accountId !== input.accountId || record.claims.deviceId !== input.deviceId)
      return null;
    const claims: NodeCredentialClaims = { ...input };
    if (!(await this.store.updateCredential(input.nodeId, { claims }))) return null;
    const latest = this.credentials.get(input.nodeId);
    if (!latest || latest.revokedAt !== null) return null;
    this.credentials.set(input.nodeId, { ...latest, claims });
    return claims;
  }

  /** Revocation epoch per account — any bump invalidates cached qualifications. */
  async accountEpoch(accountId: string): Promise<string> {
    const nodes = [...(this.nodesByAccount.get(accountId) ?? [])].sort();
    const revocations = nodes
      .map((nodeId) => this.credentials.get(nodeId)?.revokedAt ?? 0)
      .join(',');
    return sha256Hex(accountId + '|' + revocations);
  }

  /**
   * Owner-facing overview of one node (no secret material, no digests) —
   * reads the hydrated cache; null when the node is unknown.
   */
  nodeOverview(nodeId: string): {
    claims: NodeCredentialClaims;
    revokedAt: number | null;
    revocationReason: string | null;
  } | null {
    const record = this.credentials.get(nodeId);
    if (!record) return null;
    return {
      claims: record.claims,
      revokedAt: record.revokedAt,
      revocationReason: record.revocationReason
    };
  }

  /**
   * Every node of one account, revoked included — the admin listing. Same
   * single-writer cache; the durable store remains the boot-time source.
   */
  accountNodes(accountId: string): Array<{
    claims: NodeCredentialClaims;
    revokedAt: number | null;
    revocationReason: string | null;
  }> {
    return [...(this.nodesByAccount.get(accountId) ?? [])]
      .map((nodeId) => this.credentials.get(nodeId))
      .filter((record): record is StoredCredentialRecord => record !== undefined)
      .map((record) => ({
        claims: record.claims,
        revokedAt: record.revokedAt,
        revocationReason: record.revocationReason
      }));
  }

  /**
   * Possession check used at handshake and on any re-connect: the node proves
   * knowledge of the credential secret by HMACing a control-plane nonce. A
   * revoked credential refuses before the proof is even examined.
   */
  verifyPossession(input: {
    nodeId: string;
    nonce: string;
    proof: string;
    now: number;
  }):
    | { status: 'verified'; claims: NodeCredentialClaims }
    | { status: 'refused'; reason: HandshakeRefusal } {
    const record = this.credentials.get(input.nodeId);
    if (!record) return { status: 'refused', reason: 'credential_unknown' };
    if (
      record.revokedAt !== null &&
      (!Number.isFinite(record.revokedAt) ||
        !Number.isFinite(input.now) ||
        record.revokedAt <= input.now)
    )
      return { status: 'refused', reason: 'credential_revoked' };
    if (!Number.isFinite(input.now)) return { status: 'refused', reason: 'credential_unknown' };
    const secret = this.secrets.load(input.nodeId);
    if (secret === null) return { status: 'refused', reason: 'credential_unknown' };
    const expected = computeDelegationProof(secret, input.nonce);
    if (!hexProofsEqual(expected, input.proof))
      return { status: 'refused', reason: 'credential_unknown' };
    return { status: 'verified', claims: record.claims };
  }

  /**
   * Envelope proof check for the command path: the delegation proof is an
   * HMAC of the canonical envelope material under the credential secret, so
   * a forged or cross-node envelope fails closed (beyond-transport-TLS
   * validation, §14).
   */
  verifyDelegation(input: {
    nodeId: string;
    material: string;
    proof: string;
    now: number;
  }):
    | { status: 'verified'; claims: NodeCredentialClaims }
    | { status: 'refused'; reason: HandshakeRefusal } {
    return this.verifyPossession({ ...input, nonce: input.material });
  }

  /**
   * Retrievable secret for control-plane proof minting (hello-ok answers,
   * command envelopes). Same store the verification path reads; a node the
   * authority cannot recall has no secret to mint with — fail closed.
   */
  credentialSecret(nodeId: string, now?: number): string | null {
    const record = this.credentials.get(nodeId);
    if (!record) return null;
    if (now !== undefined && !Number.isFinite(now)) return null;
    if (
      record.revokedAt !== null &&
      (!Number.isFinite(record.revokedAt) || now === undefined || record.revokedAt <= now)
    )
      return null;
    return this.secrets.load(nodeId);
  }
}
