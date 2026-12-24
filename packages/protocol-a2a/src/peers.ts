import type { A2AApprovedPeer, A2APeerRegistry, A2APeerScope } from './client.js';

/**
 * P25b production peer approvals: an outbound peer connection is a PERSISTENT
 * AUTHORIZATION FACT, deliberately separate from the mutable peer-CARD cache
 * (a2a_peer_cards). Approving a peer records:
 * - the scope that owns the approval (tenant + workspace): another scope
 *   asking for the same peerId is "not approved", never a shared connection;
 * - the agent card EXACTLY as captured at approval (the adapter never
 *   re-fetches cards — a remotely rotated card cannot widen permissions);
 * - the approved ORIGIN (baseUrl): the card's interface URLs must sit on it,
 *   every wire request is origin-pinned, redirects are refused, and a baseUrl
 *   change is a NEW approval (update rewrites the fact and bumps revision);
 * - a SEALED credentialRef: values never live here, never transit the
 *   protocol adapter, and are decrypted only by a scope-aware resolver that
 *   re-verifies this very record (peer + scope + origin + live state).
 *
 * revision/enabled/revokedAt give update-and-revoke semantics that are
 * re-verified in real time: every outbound operation resolves the CURRENT
 * record, so a revocation takes effect on the very next call with no cache
 * TTL to wait out.
 */

export interface A2APeerApprovalRecord {
  readonly peerId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Agent card JSON exactly as captured at approval. */
  readonly cardJson: unknown;
  /** Card version string captured with the card (informational, from the card). */
  readonly cardVersion: string;
  /** Approved origin; wire requests and credential resolution are pinned to it. */
  readonly baseUrl: string;
  /** Sealed credential reference; values never pass through this store. */
  readonly credentialRef: string | null;
  /** Monotonic per-peer revision; every update bumps it. */
  readonly revision: number;
  /** Disabled approvals stay queryable but are not live. */
  readonly enabled: boolean;
  /** Terminal revocation timestamp; null while the approval is live-eligible. */
  readonly revokedAt: Date | null;
  /** Subject that approved the peer (audit provenance). */
  readonly approvedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ApprovePeerInput {
  readonly peerId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly cardJson: unknown;
  readonly cardVersion: string;
  readonly baseUrl: string;
  readonly credentialRef: string | null;
  readonly approvedBy: string;
  readonly now: Date;
}

export interface UpdatePeerInput {
  readonly peerId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Card replacement (a re-captured approval); omitted leaves the card alone. */
  readonly cardJson?: unknown;
  readonly cardVersion?: string;
  /** Origin change: takes effect immediately for subsequent resolutions. */
  readonly baseUrl?: string;
  /** Credential swap; the old sealed reference simply stops being used. */
  readonly credentialRef?: string | null;
  readonly enabled?: boolean;
  readonly now: Date;
}

export interface RevokePeerInput {
  readonly peerId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly now: Date;
}

export interface PeerApprovalKey {
  readonly peerId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}

/**
 * Persistence port for approved peers. Scope-keyed everywhere: a record is
 * only ever read, updated or revoked through the (peer, tenant, workspace)
 * identity that owns it — one scope can never touch another's approval.
 */
export interface A2APeerApprovalStore {
  /**
   * Create or re-approve: sets the approval facts, bumps the revision,
   * clears any prior revocation and enables the peer. Idempotent per facts
   * (same facts → same revision, no bump).
   */
  approvePeer(input: ApprovePeerInput): Promise<A2APeerApprovalRecord>;
  /** Update the facts of a live approval (revision bump); null when the (peer, scope) approval does not exist. */
  updatePeer(input: UpdatePeerInput): Promise<A2APeerApprovalRecord | null>;
  /** Terminal: sets revokedAt and disables. False when there was nothing to revoke. */
  revokePeer(input: RevokePeerInput): Promise<boolean>;
  /** Raw record (revoked included — callers decide liveness); null when unknown for this scope. */
  getPeerApproval(key: PeerApprovalKey): Promise<A2APeerApprovalRecord | null>;
  /** All approvals owned by the scope, newest update first. */
  listPeerApprovals(scope: A2APeerScope): Promise<A2APeerApprovalRecord[]>;
}

export function isPeerApprovalLive(record: A2APeerApprovalRecord): boolean {
  return record.revokedAt === null && record.enabled;
}

/** Deterministic scope→map segment key (memory store only). */
function keyOf(key: PeerApprovalKey): string {
  return `${key.tenantId}\n${key.workspaceId}\n${key.peerId}`;
}

/**
 * Canonical JSON form (recursively key-sorted): the memory store compares
 * card facts the way PG's jsonb does — structurally, not by reference — so
 * re-approving the same card content is idempotent in BOTH stores.
 */
export function canonicalPeerCardJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalPeerCardJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalPeerCardJson(v)}`).join(',')}}`;
}

/** In-memory approval store (tests and non-durable deployments). */
export class InMemoryA2APeerApprovalStore implements A2APeerApprovalStore {
  private readonly records = new Map<string, A2APeerApprovalRecord>();

  async approvePeer(input: ApprovePeerInput): Promise<A2APeerApprovalRecord> {
    const key = keyOf(input);
    const existing = this.records.get(key);
    const now = input.now;
    if (existing) {
      const sameFacts =
        canonicalPeerCardJson(existing.cardJson) === canonicalPeerCardJson(input.cardJson) &&
        existing.cardVersion === input.cardVersion &&
        existing.baseUrl === input.baseUrl &&
        existing.credentialRef === input.credentialRef &&
        existing.enabled &&
        existing.revokedAt === null;
      // Re-approving a revoked peer is a NEW approval: the revision bumps so
      // credential resolvers sealed against the old revision re-verify.
      if (sameFacts) return existing;
      const record: A2APeerApprovalRecord = {
        peerId: input.peerId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        cardJson: input.cardJson,
        cardVersion: input.cardVersion,
        baseUrl: input.baseUrl,
        credentialRef: input.credentialRef,
        revision: existing.revision + 1,
        enabled: true,
        revokedAt: null,
        approvedBy: input.approvedBy,
        createdAt: existing.createdAt,
        updatedAt: now
      };
      this.records.set(key, record);
      return record;
    }
    const record: A2APeerApprovalRecord = {
      peerId: input.peerId,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      cardJson: input.cardJson,
      cardVersion: input.cardVersion,
      baseUrl: input.baseUrl,
      credentialRef: input.credentialRef,
      revision: 1,
      enabled: true,
      revokedAt: null,
      approvedBy: input.approvedBy,
      createdAt: now,
      updatedAt: now
    };
    this.records.set(key, record);
    return record;
  }

  async updatePeer(input: UpdatePeerInput): Promise<A2APeerApprovalRecord | null> {
    const key = keyOf(input);
    const existing = this.records.get(key);
    if (!existing) return null;
    const record: A2APeerApprovalRecord = {
      ...existing,
      ...(input.cardJson !== undefined ? { cardJson: input.cardJson } : {}),
      ...(input.cardVersion !== undefined ? { cardVersion: input.cardVersion } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.credentialRef !== undefined ? { credentialRef: input.credentialRef } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      revision: existing.revision + 1,
      updatedAt: input.now
    };
    this.records.set(key, record);
    return record;
  }

  async revokePeer(input: RevokePeerInput): Promise<boolean> {
    const key = keyOf(input);
    const existing = this.records.get(key);
    if (!existing) return false;
    if (existing.revokedAt !== null) return false; // already terminal
    this.records.set(key, {
      ...existing,
      enabled: false,
      revokedAt: input.now,
      revision: existing.revision + 1,
      updatedAt: input.now
    });
    return true;
  }

  async getPeerApproval(key: PeerApprovalKey): Promise<A2APeerApprovalRecord | null> {
    return this.records.get(keyOf(key)) ?? null;
  }

  async listPeerApprovals(scope: A2APeerScope): Promise<A2APeerApprovalRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) => record.tenantId === scope.tenantId && record.workspaceId === scope.workspaceId
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
}

/**
 * The production A2APeerRegistry: resolves an approval through the store on
 * EVERY call (no caching — revocation is real-time), enforces scope
 * ownership and liveness, and hands the adapter only the live wire facts.
 */
export class LiveApprovedPeerDirectory implements A2APeerRegistry {
  constructor(private readonly store: A2APeerApprovalStore) {}

  async getPeer(peerId: string, scope: A2APeerScope): Promise<A2AApprovedPeer | null> {
    const record = await this.store.getPeerApproval({
      peerId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId
    });
    if (!record || !isPeerApprovalLive(record)) return null;
    return {
      peerId: record.peerId,
      cardJson: record.cardJson,
      baseUrl: record.baseUrl,
      credentialRef: record.credentialRef
    };
  }
}
