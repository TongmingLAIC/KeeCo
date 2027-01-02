import type { A2APeerScope } from './client.js';

/**
 * P25b review1: outbound peer credentials are an ENCRYPTED CONFIGURATION fact
 * owned by the approving scope — a different object from inbound machine
 * authentication. The inbound side (P01c gateway_api_keys) stores IRREVERSIBLE
 * HASHES of tokens presented TO this deployment: those can never be decrypted,
 * never be forwarded to a remote peer, and this store never reads them. Here
 * the deployment keeps, REVERSIBLY but sealed (SecretsBox AES-256-GCM, the
 * existing secrets package — no second crypto, no second key vault), the
 * header set it presents TO an approved remote peer:
 *
 * - scope-owned (tenant + workspace + peerId): another scope never sees this
 *   configuration, exactly like the approval it serves;
 * - bound by AAD to tenant/workspace/peer/origin/credentialRef/revision: a
 *   ciphertext captured for one binding cannot be replayed against another
 *   (wrong origin, wrong peer, wrong scope, or a superseded revision all fail
 *   authentication), so restoring an old ciphertext byte-for-byte after a
 *   rotation still refuses to open;
 * - rotation replaces the ciphertext and bumps the revision under an
 *   optimistic-concurrency guard; the plaintext exists only inside the
 *   resolver call — never at rest, never in ledger rows, receipts or logs;
 * - revocation is terminal: the next resolution refuses (fail closed, never
 *   anonymous/no-header degradation);
 * - writes go through a NARROW subject-authorization port — never "same
 *   deployment tenant therefore allowed": the current decision must target
 *   this subject and this approved peer.
 */

export interface A2APeerCredentialRecord {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerId: string;
  /** Opaque reference the peer approval must carry (approval ↔ config link). */
  readonly credentialRef: string;
  /** Approved origin, bound into the sealed data (AAD) — never the plaintext. */
  readonly origin: string;
  /** SecretsBox ciphertext of the header-set JSON; the plaintext never lands here. */
  readonly sealedHeaders: string;
  /** Keyring slot that sealed the value (audit id only, never key material). */
  readonly sealedByKeyId: string;
  /** Bumps on every rotation; part of the sealed binding. */
  readonly revision: number;
  /** Terminal revocation timestamp; null while the configuration is live. */
  readonly revokedAt: Date | null;
  /** Subject that created the configuration (audit provenance). */
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SetPeerCredentialInput {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerId: string;
  readonly credentialRef: string;
  readonly origin: string;
  readonly sealedHeaders: string;
  readonly sealedByKeyId: string;
  readonly createdBy: string;
  readonly now: Date;
  /**
   * Optimistic-concurrency guard: the prior revision the writer observed
   * (null to create). A concurrent rotation moves the revision and this call
   * fails instead of silently overwriting.
   */
  readonly expectedPriorRevision: number | null;
}

export interface RevokePeerCredentialInput {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerId: string;
  readonly now: Date;
}

export interface PeerCredentialKey {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerId: string;
}

/** Lost a create/rotate race: the stored revision moved under the writer. */
export class A2APeerCredentialConflictError extends Error {
  constructor(peerId: string, expected: number | null) {
    super(`对端 ${peerId} 凭据被并发修改（写入者观察到修订 ${expected ?? 'none'}）`);
    this.name = 'A2APeerCredentialConflictError';
  }
}

/** Narrow subject authorization for credential management (review1). */
export interface A2APeerCredentialSubject {
  readonly kind: string;
  readonly id: string;
}

export interface A2APeerCredentialDecision {
  readonly allowed: boolean;
  /** Port-controlled refusal reason (shown to the managing operator). */
  readonly reason?: string;
}

export interface A2APeerCredentialAuthority {
  /**
   * CURRENT decision whether THIS subject may manage (configure/rotate/
   * revoke) the credential of the approved peer in this scope. Implementations
   * must decide per subject + peer — tenant membership alone is never a
   * substitute for a decision that targets the approved peer.
   */
  authorizeCredentialManagement(input: {
    readonly subject: A2APeerCredentialSubject;
    readonly peerId: string;
    readonly scope: A2APeerScope;
  }): Promise<A2APeerCredentialDecision>;
}

/**
 * Persistence port for the sealed outbound credential configuration. The
 * vault stores OPAQUE sealed strings — it never sees plaintext, never performs
 * crypto, and is scope-keyed everywhere: a record is only ever read, rotated
 * or revoked through the (tenant, workspace, peer) identity that owns it.
 */
export interface A2APeerCredentialVault {
  /** Create or rotate under the optimistic guard; conflict throws. */
  setCredential(input: SetPeerCredentialInput): Promise<A2APeerCredentialRecord>;
  /** Terminal: sets revokedAt. False when there was nothing (live) to revoke. */
  revokeCredential(input: RevokePeerCredentialInput): Promise<boolean>;
  /** Raw record (revoked included — callers decide liveness); null when unknown for this scope. */
  getCredential(key: PeerCredentialKey): Promise<A2APeerCredentialRecord | null>;
}

export function isPeerCredentialLive(record: A2APeerCredentialRecord): boolean {
  return record.revokedAt === null;
}

/**
 * Canonical AAD bytes binding one ciphertext to its exact authorization
 * context: tenant, workspace, peer, approved origin, credential reference and
 * the revision the seal was made under. JSON encoding keeps the fields
 * unambiguous (embedded separators cannot forge field boundaries); the
 * constant prefix versions the format.
 */
export function peerCredentialBinding(input: {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerId: string;
  readonly origin: string;
  readonly credentialRef: string;
  readonly revision: number;
}): Uint8Array {
  const canonical = JSON.stringify({
    v: 'a2a-peer-credential/1',
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    peerId: input.peerId,
    origin: input.origin,
    credentialRef: input.credentialRef,
    revision: input.revision
  });
  return new TextEncoder().encode(canonical);
}

/** Deterministic scope→map segment key (memory store only). */
function keyOf(key: PeerCredentialKey): string {
  return `${key.tenantId}\n${key.workspaceId}\n${key.peerId}`;
}

/** In-memory credential vault (tests and non-durable deployments). */
export class InMemoryA2APeerCredentialVault implements A2APeerCredentialVault {
  private readonly records = new Map<string, A2APeerCredentialRecord>();

  async setCredential(input: SetPeerCredentialInput): Promise<A2APeerCredentialRecord> {
    const key = keyOf(input);
    const existing = this.records.get(key);
    if (existing) {
      const prior = input.expectedPriorRevision;
      if (prior === null || existing.revision !== prior)
        throw new A2APeerCredentialConflictError(input.peerId, prior);
      const record: A2APeerCredentialRecord = {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        peerId: input.peerId,
        credentialRef: input.credentialRef,
        origin: input.origin,
        sealedHeaders: input.sealedHeaders,
        sealedByKeyId: input.sealedByKeyId,
        revision: existing.revision + 1,
        revokedAt: null,
        createdBy: input.createdBy,
        createdAt: existing.createdAt,
        updatedAt: input.now
      };
      this.records.set(key, record);
      return record;
    }
    if (input.expectedPriorRevision !== null)
      throw new A2APeerCredentialConflictError(input.peerId, input.expectedPriorRevision);
    const record: A2APeerCredentialRecord = {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      peerId: input.peerId,
      credentialRef: input.credentialRef,
      origin: input.origin,
      sealedHeaders: input.sealedHeaders,
      sealedByKeyId: input.sealedByKeyId,
      revision: 1,
      revokedAt: null,
      createdBy: input.createdBy,
      createdAt: input.now,
      updatedAt: input.now
    };
    this.records.set(key, record);
    return record;
  }

  async revokeCredential(input: RevokePeerCredentialInput): Promise<boolean> {
    const existing = this.records.get(keyOf(input));
    if (!existing) return false;
    if (existing.revokedAt !== null) return false; // already terminal
    this.records.set(keyOf(input), { ...existing, revokedAt: input.now, updatedAt: input.now });
    return true;
  }

  async getCredential(key: PeerCredentialKey): Promise<A2APeerCredentialRecord | null> {
    return this.records.get(keyOf(key)) ?? null;
  }
}
