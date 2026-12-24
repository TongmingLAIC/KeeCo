import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import {
  SyncError,
  type SyncPendingIntent,
  type SyncResourceKind,
  type SyncTombstone
} from './types.js';

/**
 * EC-05c authority handoff.
 *
 * Phase chain (fixed):
 *   requested → validated → freezing → snapshot-ready → target-prepared
 *             → source-sealed → target-active → completed
 *
 * Invariants encoded here:
 *   - a seal proof may only be derived AFTER the source-sealed fact is
 *     committed; the coordinator never signs first and persists later;
 *   - the source can never self-unseal on timeout — before sealing a freeze
 *     may abort and hand service back, after sealing only forward completion
 *     (re-prepare from the same final manifest) exists;
 *   - a target activates with its own prepared record exactly once, at the
 *     next epoch; repeat calls return the same epoch, never a new one;
 *   - an A → B transfer proof cannot reactivate B once a B → C transfer has
 *     superseded it;
 *   - prepared material expires, and expiry never authorizes takeover.
 */

export type HandoffPhase =
  | 'requested'
  | 'validated'
  | 'freezing'
  | 'snapshot-ready'
  | 'target-prepared'
  | 'source-sealed'
  | 'target-active'
  | 'completed'
  | 'aborted';

export const HANDOFF_TRANSITIONS: Readonly<Record<HandoffPhase, readonly HandoffPhase[]>> =
  Object.freeze({
    requested: ['validated', 'aborted'],
    validated: ['freezing', 'aborted'],
    freezing: ['snapshot-ready', 'aborted'],
    'snapshot-ready': ['target-prepared', 'aborted'],
    'target-prepared': ['source-sealed', 'aborted'],
    'source-sealed': ['target-active'],
    'target-active': ['completed'],
    completed: [],
    aborted: []
  });

export interface AuthorityRef {
  readonly nodeId: string;
  /** Authority epoch the node currently believes it owns. */
  readonly epoch: number;
}

export type HandoffDisposition = 'migrate' | 'fixed-copy' | 'external-authority';

/**
 * One manifest row. Moving a Session must not implicitly move files, identity,
 * enterprise grants or live Runs: every related resource states its fate.
 */
export interface HandoffManifestEntry {
  readonly resourceId: string;
  readonly version: string;
  readonly digest: string | null;
  readonly disposition: HandoffDisposition;
  readonly note?: string;
}

export interface HandoffManifest {
  readonly entries: readonly HandoffManifestEntry[];
  readonly pendingIntents: readonly SyncPendingIntent[];
  readonly deletions: readonly SyncTombstone[];
  /** Dedup keys carried across so a replayed request stays one fact. */
  readonly dedup: readonly string[];
  /** Minimum governance source; the target re-verifies it at activation. */
  readonly governance: { readonly policyRevision: number; readonly source: string };
  readonly digest: string;
}

export interface HandoffRecord {
  readonly transferId: string;
  readonly tenantId: string;
  readonly resourceKind: 'session' | 'document' | 'artifact' | 'memory';
  readonly resourceId: string;
  readonly source: AuthorityRef;
  readonly target: AuthorityRef;
  /** The epoch the target would own after activation (source.epoch + 1). */
  readonly epoch: number;
  readonly phase: HandoffPhase;
  /** CAS counter; every transition increments it. */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly freezingSince: string | null;
  readonly finalCursor: string | null;
  readonly finalRevision: number | null;
  readonly manifest: HandoffManifest | null;
  readonly snapshotDigest: string | null;
  readonly prepared: {
    readonly at: string;
    readonly expiresAt: string;
    readonly epoch: number;
  } | null;
  readonly sealed: {
    readonly at: string;
    readonly proofDigest: string;
    readonly sourceEpoch: number;
  } | null;
  readonly activation: {
    readonly at: string;
    readonly epoch: number;
    readonly proofDigest: string;
  } | null;
  readonly aborted: { readonly at: string; readonly reason: string } | null;
  /** Set when a later transfer from the same target supersedes this chain. */
  readonly supersededBy: string | null;
}

/** Only produced from a committed `source-sealed` record. */
export interface HandoffProof {
  readonly transferId: string;
  readonly tenantId: string;
  readonly resourceKind: HandoffRecord['resourceKind'];
  readonly resourceId: string;
  readonly source: AuthorityRef;
  readonly target: AuthorityRef;
  readonly epoch: number;
  readonly finalCursor: string | null;
  readonly finalRevision: number | null;
  readonly manifestDigest: string;
  readonly snapshotDigest: string;
  readonly sealedAt: string;
  readonly digest: string;
}

export interface HandoffStore {
  create(record: HandoffRecord): Promise<'created' | 'exists'>;
  read(transferId: string): Promise<HandoffRecord | null>;
  /** CAS on `revision`; null means someone else moved first. */
  update(
    transferId: string,
    expectedRevision: number,
    mutate: (record: HandoffRecord) => HandoffRecord
  ): Promise<HandoffRecord | null>;
  /**
   * Any sync resource kind may be ASKED about; only session/document/artifact
   * chains can ever be CREATED (`HandoffRecord` stays narrow). Widening the
   * lookup keeps callers that enumerate every domain (exit facts, status view)
   * type-safe and returns `[]` for kinds without a chain — the store never
   * invents a record for a kind it cannot hold.
   */
  listByResource(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string
  ): Promise<HandoffRecord[]>;
}

/**
 * Governance re-verification at activation. The manifest names the policy
 * source it was sealed under; a target must not activate material whose
 * enterprise grant was withdrawn, whose account claim moved, or whose policy
 * revision regressed while the transfer was in flight (fail-closed).
 */
export interface HandoffGovernanceDecision {
  readonly allowed: boolean;
  /** The governance revision the target currently enforces. */
  readonly policyRevision: number;
  readonly reason?: string;
}

export interface HandoffGovernancePort {
  verify(input: {
    readonly tenantId: string;
    readonly resourceKind: HandoffRecord['resourceKind'];
    readonly resourceId: string;
    readonly target: AuthorityRef;
    readonly manifest: HandoffManifest;
  }): Promise<HandoffGovernanceDecision>;
}

export interface HandoffCoordinatorOptions {
  now?: () => Date;
  preparedTtlMs?: number;
  /** When present, every activation re-verifies governance (never cached). */
  governance?: HandoffGovernancePort;
}

const PREPARED_TTL_MS = 30 * 60 * 1000;

const template = {
  entries: [] as readonly HandoffManifestEntry[],
  pendingIntents: [] as readonly SyncPendingIntent[],
  deletions: [] as readonly SyncTombstone[],
  dedup: [] as readonly string[],
  governance: { policyRevision: 0, source: '' }
};

export function manifestDigest(input: Omit<HandoffManifest, 'digest'>): string {
  return `sha256:${createHash('sha256').update(canonicalJson(input)).digest('hex')}`;
}

export function buildManifest(input: Partial<Omit<HandoffManifest, 'digest'>>): HandoffManifest {
  const body = { ...template, ...input };
  return { ...body, digest: manifestDigest(body) };
}

const proofDigestOf = (body: Omit<HandoffProof, 'digest'>): string =>
  `sha256:${createHash('sha256')
    .update(`keeco-handoff-proof/v1:${canonicalJson(body)}`)
    .digest('hex')}`;

const fail: (code: SyncError['code'], status: number, message: string) => never = (
  code,
  status,
  message
) => {
  throw new SyncError(code, status, message);
};

const assertPhase = (record: HandoffRecord, expected: HandoffPhase): void => {
  if (record.phase !== expected)
    fail('sync_phase_invalid', 409, `Transfer is ${record.phase}, expected ${expected}`);
};

export class AuthorityHandoffCoordinator {
  private readonly now: () => Date;
  private readonly ttl: number;
  private readonly governance: HandoffGovernancePort | null;

  constructor(
    private readonly store: HandoffStore,
    options: HandoffCoordinatorOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.ttl = options.preparedTtlMs ?? PREPARED_TTL_MS;
    this.governance = options.governance ?? null;
  }

  async request(input: {
    transferId: string;
    tenantId: string;
    resourceKind: HandoffRecord['resourceKind'];
    resourceId: string;
    source: AuthorityRef;
    target: AuthorityRef;
  }): Promise<HandoffRecord> {
    if (input.source.nodeId === input.target.nodeId)
      fail('sync_phase_invalid', 409, 'Source and target must differ');
    const siblings = await this.store.listByResource(
      input.tenantId,
      input.resourceKind,
      input.resourceId
    );
    const live = siblings.find(
      (record) =>
        record.phase !== 'completed' && record.phase !== 'aborted' && record.supersededBy === null
    );
    if (live)
      fail('sync_phase_invalid', 409, `Transfer ${live.transferId} already owns this resource`);
    const at = this.now().toISOString();
    const record: HandoffRecord = {
      ...input,
      epoch: Math.max(input.source.epoch, input.target.epoch) + 1,
      phase: 'requested',
      revision: 0,
      createdAt: at,
      updatedAt: at,
      freezingSince: null,
      finalCursor: null,
      finalRevision: null,
      manifest: null,
      snapshotDigest: null,
      prepared: null,
      sealed: null,
      activation: null,
      aborted: null,
      supersededBy: null
    };
    const created = await this.store.create(record);
    if (created === 'exists')
      fail('sync_phase_invalid', 409, `Transfer ${input.transferId} already exists`);
    return record;
  }

  async validate(transferId: string): Promise<HandoffRecord> {
    return this.step(transferId, ['requested'], 'validated');
  }

  /** Freezing is explicit and visible; its timeout is not takeover authority. */
  async freeze(transferId: string): Promise<HandoffRecord> {
    return this.step(transferId, ['validated'], 'freezing');
  }

  async snapshotReady(
    transferId: string,
    final: {
      finalCursor: string | null;
      finalRevision: number;
      manifest: HandoffManifest;
    }
  ): Promise<HandoffRecord> {
    const { digest, ...body } = final.manifest;
    if (digest !== manifestDigest(body))
      fail('sync_phase_invalid', 409, 'Manifest digest does not match its contents');
    return this.step(transferId, ['freezing'], 'snapshot-ready', (record) => ({
      ...record,
      finalCursor: final.finalCursor,
      finalRevision: final.finalRevision,
      manifest: final.manifest,
      snapshotDigest: final.manifest.digest
    }));
  }

  /**
   * Target prepares (read-only). From `snapshot-ready` this advances the chain.
   * From `source-sealed` this is a re-prepare of the SAME final manifest after
   * prepared material expired — forward only, never an unseal.
   */
  async prepare(transferId: string): Promise<HandoffRecord> {
    const record = await this.mustRead(transferId);
    if (record.phase === 'source-sealed') {
      if (record.supersededBy !== null)
        fail('sync_handoff_epoch_stale', 409, 'Transfer chain was superseded');
      const at = this.now();
      return this.commit(record, {
        ...record,
        prepared: {
          at: at.toISOString(),
          expiresAt: new Date(at.getTime() + this.ttl).toISOString(),
          epoch: record.epoch
        }
      });
    }
    assertPhase(record, 'snapshot-ready');
    const at = this.now();
    return this.transition(record, 'target-prepared', (current) => ({
      ...current,
      prepared: {
        at: at.toISOString(),
        expiresAt: new Date(at.getTime() + this.ttl).toISOString(),
        epoch: current.epoch
      }
    }));
  }

  /**
   * Persist the seal FIRST, then derive the proof from the committed record.
   * A crash between the two surfaces as "sealed, no proof delivered": the
   * caller re-queries the same transfer and forward-completes.
   */
  async seal(transferId: string): Promise<{ record: HandoffRecord; proof: HandoffProof }> {
    const record = await this.step(transferId, ['target-prepared'], 'source-sealed', (current) => {
      if (current.manifest === null || current.snapshotDigest === null)
        fail('sync_handoff_seal_unproven', 409, 'No committed snapshot to seal');
      return {
        ...current,
        sealed: {
          at: this.now().toISOString(),
          proofDigest: '',
          sourceEpoch: current.source.epoch
        }
      };
    });
    const body = this.proofBody(record);
    const proof: HandoffProof = { ...body, digest: proofDigestOf(body) };
    const committed = await this.commit(record, {
      ...record,
      sealed: { ...record.sealed!, proofDigest: proof.digest }
    });
    // A new transfer out of this target supersedes any chain into it.
    await this.supersedeInbound(committed);
    return { record: committed, proof };
  }

  /** Read the already-committed proof for a sealed transfer (retry path). */
  async proof(transferId: string): Promise<HandoffProof> {
    const record = await this.mustRead(transferId);
    if (
      record.phase !== 'source-sealed' &&
      record.phase !== 'target-active' &&
      record.phase !== 'completed'
    )
      fail('sync_phase_invalid', 409, 'Transfer is not sealed');
    if (record.sealed === null) fail('sync_handoff_seal_unproven', 409, 'No seal fact');
    const body = this.proofBody(record);
    const digest = proofDigestOf(body);
    // A crash after committing the seal but before its digest is recoverable
    // from that same durable fact. Never manufacture a seal from a prepared row.
    if (record.sealed.proofDigest && record.sealed.proofDigest !== digest)
      fail('sync_handoff_seal_unproven', 409, 'Stored seal digest is inconsistent');
    const committed = record.sealed.proofDigest
      ? record
      : await this.commit(record, { ...record, sealed: { ...record.sealed, proofDigest: digest } });
    await this.supersedeInbound(committed);
    return { ...body, digest };
  }

  /**
   * Target activation. Idempotent: after `target-active` the same epoch is
   * returned and nothing is activated twice. A stale/superseded proof never
   * reactivates a node (A → B → C, S18).
   */
  async activate(transferId: string, proof: HandoffProof): Promise<HandoffRecord> {
    const record = await this.mustRead(transferId);
    const activated = record.phase === 'target-active' || record.phase === 'completed';
    if (!activated) assertPhase(record, 'source-sealed');
    if (record.supersededBy !== null)
      fail('sync_handoff_epoch_stale', 409, 'A later transfer superseded this chain');
    if (record.sealed === null) fail('sync_handoff_seal_unproven', 409, 'No seal fact');
    const expected = this.proofBody(record);
    const recomputed = proofDigestOf(expected);
    if (proof.digest !== record.sealed.proofDigest || recomputed !== record.sealed.proofDigest)
      fail('sync_handoff_seal_unproven', 409, 'Proof digest does not match the seal fact');
    const { digest: suppliedDigest, ...suppliedBody } = proof;
    if (suppliedDigest !== recomputed || canonicalJson(suppliedBody) !== canonicalJson(expected))
      fail('sync_handoff_seal_unproven', 409, 'Proof does not match this transfer');
    if (activated) {
      if (record.activation?.epoch === record.epoch && record.activation.proofDigest === recomputed)
        return record;
      fail('sync_phase_invalid', 409, 'Transfer already activated at another epoch');
    }
    // Governance is re-verified at activation, never inherited from the seal:
    // a withdrawn grant, moved account claim or regressed policy revision
    // blocks activation entirely (fail-closed).
    if (this.governance !== null && record.manifest !== null) {
      const decision = await this.governance.verify({
        tenantId: record.tenantId,
        resourceKind: record.resourceKind,
        resourceId: record.resourceId,
        target: record.target,
        manifest: record.manifest
      });
      if (!decision.allowed)
        fail(
          'sync_governance_stale',
          409,
          decision.reason ?? 'Governance no longer permits activation'
        );
      if (decision.policyRevision < record.manifest.governance.policyRevision)
        fail(
          'sync_governance_stale',
          409,
          'Governance policy revision regressed below the sealed revision'
        );
    }
    const prepared = record.prepared;
    if (prepared === null || prepared.epoch !== record.epoch)
      fail('sync_handoff_prepared_expired', 409, 'Target was never prepared');
    if (Date.parse(prepared.expiresAt) <= this.now().getTime())
      fail(
        'sync_handoff_prepared_expired',
        409,
        'Prepared material expired; re-prepare forward from the same manifest'
      );
    return this.transition(record, 'target-active', (current) => ({
      ...current,
      activation: {
        at: this.now().toISOString(),
        epoch: current.epoch,
        proofDigest: proof.digest
      }
    }));
  }

  async complete(transferId: string): Promise<HandoffRecord> {
    return this.step(transferId, ['target-active'], 'completed');
  }

  /**
   * Abort is only legal before sealing. After `source-sealed` the source stays
   * sealed: recovery is forward (activate / re-prepare), never a timeout reset.
   */
  async abort(transferId: string, reason: string): Promise<HandoffRecord> {
    const record = await this.mustRead(transferId);
    if (!HANDOFF_TRANSITIONS[record.phase].includes('aborted'))
      fail('sync_phase_invalid', 409, `Transfer is ${record.phase}; it cannot be aborted`);
    return this.transition(record, 'aborted', (current) => ({
      ...current,
      aborted: { at: this.now().toISOString(), reason }
    }));
  }

  /** Visible freeze timeout fact; it authorizes nothing by itself. */
  freezeTimeout(
    transferId: string,
    afterMs: number
  ): Promise<{
    record: HandoffRecord;
    timedOut: boolean;
    takeover: false;
  }> {
    return this.mustRead(transferId).then((record) => ({
      record,
      timedOut:
        record.phase === 'freezing' &&
        record.freezingSince !== null &&
        this.now().getTime() - Date.parse(record.freezingSince) >= afterMs,
      takeover: false
    }));
  }

  /**
   * Restoring an old full backup must be read-only once a handoff out of that
   * authority has sealed. This is a local inspection, not a new grant.
   */
  async inspectRestore(
    tenantId: string,
    resourceKind: HandoffRecord['resourceKind'],
    resourceId: string
  ): Promise<{ mode: 'writable' | 'read-only'; reason: string; transferId?: string }> {
    const records = await this.store.listByResource(tenantId, resourceKind, resourceId);
    const sealed = records.find(
      (record) =>
        record.phase === 'source-sealed' ||
        record.phase === 'target-active' ||
        record.phase === 'completed'
    );
    if (!sealed) return { mode: 'writable', reason: 'No sealed handoff exists for this resource' };
    return {
      mode: 'read-only',
      reason: 'A sealed handoff exists; verify against the current authority before writing',
      transferId: sealed.transferId
    };
  }

  // ---- internals ---------------------------------------------------------------

  private async mustRead(transferId: string): Promise<HandoffRecord> {
    const record = await this.store.read(transferId);
    if (!record) fail('sync_not_found', 404, `Transfer ${transferId} not found`);
    return record;
  }

  private async step(
    transferId: string,
    from: readonly HandoffPhase[],
    to: HandoffPhase,
    mutate: (record: HandoffRecord) => HandoffRecord = (record) => record
  ): Promise<HandoffRecord> {
    const record = await this.mustRead(transferId);
    if (record.phase === to) return record; // idempotent repeat
    if (!from.includes(record.phase))
      fail('sync_phase_invalid', 409, `Transfer is ${record.phase}, expected ${from.join('|')}`);
    if (!HANDOFF_TRANSITIONS[record.phase].includes(to))
      fail('sync_phase_invalid', 409, `Illegal transition ${record.phase} → ${to}`);
    return this.transition(record, to, mutate);
  }

  private async transition(
    record: HandoffRecord,
    to: HandoffPhase,
    mutate: (record: HandoffRecord) => HandoffRecord
  ): Promise<HandoffRecord> {
    if (!HANDOFF_TRANSITIONS[record.phase].includes(to))
      fail('sync_phase_invalid', 409, `Illegal transition ${record.phase} → ${to}`);
    const at = this.now().toISOString();
    const next: HandoffRecord = {
      ...mutate(record),
      phase: to,
      revision: record.revision + 1,
      updatedAt: at,
      freezingSince: to === 'freezing' ? (record.freezingSince ?? at) : record.freezingSince
    };
    return this.commit(record, next);
  }

  private async commit(record: HandoffRecord, next: HandoffRecord): Promise<HandoffRecord> {
    const updated = await this.store.update(record.transferId, record.revision, () => ({
      ...next,
      revision: record.revision + 1,
      updatedAt: this.now().toISOString()
    }));
    if (!updated) fail('sync_phase_invalid', 409, 'Transfer changed concurrently');
    return updated;
  }

  private proofBody(record: HandoffRecord): Omit<HandoffProof, 'digest'> {
    if (!record.sealed || !record.manifest || record.snapshotDigest === null)
      fail('sync_handoff_seal_unproven', 409, 'No committed seal to prove');
    return {
      transferId: record.transferId,
      tenantId: record.tenantId,
      resourceKind: record.resourceKind,
      resourceId: record.resourceId,
      source: record.source,
      target: record.target,
      epoch: record.epoch,
      finalCursor: record.finalCursor,
      finalRevision: record.finalRevision,
      manifestDigest: record.manifest.digest,
      snapshotDigest: record.snapshotDigest,
      sealedAt: record.sealed.at
    };
  }

  /** Sealing out of a node supersedes every chain that earlier led into it. */
  private async supersedeInbound(sealed: HandoffRecord): Promise<void> {
    const siblings = await this.store.listByResource(
      sealed.tenantId,
      sealed.resourceKind,
      sealed.resourceId
    );
    for (const other of siblings) {
      if (other.transferId === sealed.transferId) continue;
      if (other.target.nodeId !== sealed.source.nodeId) continue;
      if (other.supersededBy !== null) continue;
      if (other.phase === 'aborted') continue;
      // Includes a restored `source-sealed` record that never activated: the
      // A → B proof must not reactivate B after B → C has sealed.
      await this.store.update(other.transferId, other.revision, (current) => ({
        ...current,
        supersededBy: sealed.transferId,
        revision: current.revision + 1,
        updatedAt: this.now().toISOString()
      }));
    }
  }
}
