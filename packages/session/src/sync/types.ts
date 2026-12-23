import type { SessionSqlValue } from '../sqlite.js';

/**
 * EC-05b selective sync — domain ports and state.
 *
 * A domain (Session, Artifacts, Model config, Document, Memory) owns its data
 * and its change facts. This module owns only:
 *
 *   - persistent opaque cursors bound to scope / principal / authorization
 *     generation / projection generation;
 *   - the committed high-water contract (never `MAX(sequence)`);
 *   - tombstones, pending offline intents, same-requestKey replay;
 *   - the authority handoff record used by EC-05c.
 *
 * Nothing here copies a whole database, becomes a second resource authority,
 * or transports rows itself. A thin pump only moves pages.
 */

export type SyncResourceKind = 'session' | 'artifact' | 'document' | 'model-config' | 'memory';

export interface SyncPrincipal {
  readonly type: 'user' | 'device' | 'agent';
  readonly id: string;
}

export interface SyncScope {
  readonly tenantId: string;
  readonly principal: SyncPrincipal;
  readonly resourceKind: SyncResourceKind;
  /** Empty string = the collection as a whole (session list, catalog, …). */
  readonly resourceId: string;
}

export type SyncErrorCode =
  | 'sync_scope_mismatch'
  | 'sync_cursor_invalid'
  | 'sync_cursor_unknown'
  | 'sync_cursor_expired'
  | 'sync_authorization_stale'
  | 'sync_projection_stale'
  | 'sync_cursor_regression'
  | 'sync_gap'
  | 'sync_conflict'
  | 'sync_not_found'
  | 'sync_phase_invalid'
  | 'sync_handoff_epoch_stale'
  | 'sync_handoff_seal_unproven'
  | 'sync_handoff_prepared_expired'
  | 'sync_governance_stale'
  | 'sync_intent_principal_mismatch'
  | 'claim_plan_shape_mismatch'
  // N5 cloud selection authority (A01 ruling 2026-10-18): the persisted
  // allow-list is a separate authority from the request, so its failures are
  // named instead of being folded into a generic 400/500. `invalid` = the
  // write payload cannot become a selection (unsupported dimension, empty
  // selection, bad id); `conflict` = the optional `ifRevision` CAS lost (a
  // missing row is NOT revision 0); `corrupt` = a stored row that cannot be
  // decoded — the read fails visibly and never falls back to default_all.
  | 'sync_selection_invalid'
  | 'sync_selection_conflict'
  | 'sync_selection_corrupt';

export class SyncError extends Error {
  readonly code: SyncErrorCode;
  readonly status: number;
  constructor(code: SyncErrorCode, status: number, message: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
  }
}

/**
 * A committed, readable boundary. The domain must derive it from what it has
 * actually committed and made readable — a sequence allocated by an open
 * transaction is NOT a high-water mark.
 */
export interface SyncWatermark {
  readonly value: string;
  readonly committedAt: string;
  /**
   * Monotonic domain ordinal, when the domain can express one. The engine
   * never invents it; when both sides provide it, a decrease is a regression.
   */
  readonly ordinal?: number;
}

export interface SyncChange<T = unknown> {
  readonly kind: 'upsert' | 'delete';
  readonly resourceId: string;
  readonly version: string;
  /** Content identity when bytes are involved; null for pure metadata rows. */
  readonly digest: string | null;
  readonly item?: T;
  readonly deletedAt?: string;
}

export interface SyncSnapshotPage<T = unknown> {
  readonly snapshotId: string;
  readonly items: readonly T[];
  /** null on the final page; the engine mints the incremental baseline. */
  readonly nextCursor: string | null;
  /** Keyset position of the last scanned row ('' for an empty snapshot). */
  readonly position: string;
  readonly highWater: SyncWatermark;
}

export interface SyncIncrementalPage<T = unknown> {
  readonly changes: readonly SyncChange<T>[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly highWater: SyncWatermark;
}

export interface SyncPageRequest {
  readonly cursor: string | null;
  readonly limit: number;
  /** Present from the second page onwards: the snapshot's frozen high-water. */
  readonly highWater?: SyncWatermark;
  /** Live binding handed to the domain so it can mint cursors. */
  readonly authorization: SyncAuthorizationSnapshot;
}

/**
 * A domain change source. Implementations MUST:
 *   - apply the current authorization projection (never expose hidden rows or
 *     even their counts — S17);
 *   - return tombstones for deletions instead of silently dropping rows;
 *   - make `nextCursor` chainable and monotonic, and treat an unknown or
 *     expired cursor as `sync_cursor_unknown` / `sync_cursor_expired`
 *     so the engine requests a rebuild.
 */
export interface SyncDomainPort<T = unknown> {
  /** Stable name used in cursors; changing it invalidates old cursors. */
  readonly projectionGeneration: string;
  snapshot(scope: SyncScope, request: SyncPageRequest): Promise<SyncSnapshotPage<T>>;
  incremental(scope: SyncScope, request: SyncPageRequest): Promise<SyncIncrementalPage<T>>;
  /** Current committed readable boundary (used to detect regression). */
  highWater(scope: SyncScope): Promise<SyncWatermark>;
}

export interface SyncAuthorizationSnapshot {
  /** Increments on any grant/revocation affecting this scope. */
  readonly generation: string;
  /** Applied at the moment of the read; cursor validity is bound to it. */
  readonly projection: string;
}

export const SYNC_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const SYNC_OFFLINE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const SYNC_SNAPSHOT_PAGE_LIMIT = 200;

/** Per-resource conflict policy — never "device time wins". */
export type SyncConflictStrategy = 'pending' | 'branch' | 'conflict';

export const SYNC_CONFLICT_STRATEGIES: Readonly<Record<SyncResourceKind, SyncConflictStrategy>> =
  Object.freeze({
    session: 'conflict',
    artifact: 'branch',
    document: 'conflict',
    'model-config': 'pending',
    memory: 'pending'
  });

export interface SyncConflict {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly strategy: SyncConflictStrategy;
  readonly baseVersion: string | null;
  readonly localVersion: string | null;
  readonly remoteVersion: string | null;
  readonly reason: 'divergent_edit' | 'delete_vs_edit' | 'version_regression';
}

export function syncConflict(
  strategy: SyncConflictStrategy,
  input: Omit<SyncConflict, 'strategy'>
): SyncConflict {
  return { ...input, strategy };
}

/** Offline write intent. Same requestKey + same digest replays one fact. */
export interface SyncPendingIntent {
  readonly requestKey: string;
  readonly digest: string;
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly operation: 'upsert' | 'delete';
  readonly payload: unknown;
  readonly createdAt: string;
  /**
   * The principal that queued the write. Intents are keyed per tenant, so
   * without this fact an account claim could only supersede tenant-wide —
   * silently dropping the SURVIVOR's queued writes along with the source's.
   * Rows written before attribution existed stay `undefined`; a principal-
   * bound supersede refuses them rather than assuming whose they are.
   */
  readonly principal?: SyncPrincipal;
  /**
   * Authorization generation the write was queued under. A replay under a
   * later generation is refused: the content was authorized by a grant
   * that no longer holds, so it must be re-submitted, never applied silently.
   */
  readonly authorizationGeneration?: string;
  readonly settled?: SyncPendingOutcome;
}

export interface SyncPendingOutcome {
  readonly status: 'applied' | 'rejected' | 'superseded';
  readonly result?: unknown;
  readonly settledAt: string;
}

export interface SyncTombstone {
  readonly tenantId: string;
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly version: string;
  readonly deletedAt: string;
  readonly expiresAt: string;
}

/**
 * One stored cursor, named by the scope that owns it. `updatedAt` is display
 * and bookkeeping only: it never authorizes a delivery, and the cursor body
 * stays opaque (the enumeration never decodes it).
 */
export interface SyncCursorRef {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly checkpointId: string;
  readonly updatedAt: string;
}

/** Cursor state is durable; a checkpoint is one named stream per scope. */
export interface SyncStateStore {
  readCursor(scope: SyncScope, checkpointId: string): Promise<string | null>;
  /**
   * The stored cursor together with the time it was last committed. Optional
   * so an older store still satisfies the port; when it is present the engine
   * enforces the tombstone retention window: a checkpoint last advanced
   * longer ago than tombstones are kept can no longer learn about the
   * deletions that were already swept, so it must rebuild from a snapshot
   * instead of being served a silently incomplete incremental stream.
   */
  cursorState?(
    scope: SyncScope,
    checkpointId: string
  ): Promise<{ readonly cursor: string; readonly updatedAt: Date } | null>;
  /** CAS: succeeds only when the stored cursor still equals `expected`. */
  commitCursor(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string,
    now: Date
  ): Promise<'committed' | 'stale'>;
  /** Removes one checkpoint. Used when an identity claim invalidates it. */
  deleteCursor(scope: SyncScope, checkpointId: string): Promise<boolean>;
  /**
   * Cursors stored for ONE principal, bounded and deterministically ordered
   * (resource kind, resource id, checkpoint id) — the account-claim
   * producer's enumeration face. Optional so an older store still satisfies
   * the port; when present, planning derives its checkpoint references
   * server-side instead of trusting a client-reported list, which could
   * under-report and leave the omitted cursors bound to the superseded
   * identity. A store MUST filter by the principal: unattributed rows are
   * never guessed into the list.
   */
  listCursors?(tenantId: string, principal: SyncPrincipal, limit: number): Promise<SyncCursorRef[]>;

  recordTombstone(tombstone: SyncTombstone): Promise<void>;
  listTombstones(
    tenantId: string,
    resourceKind: SyncResourceKind,
    since: string,
    limit: number
  ): Promise<SyncTombstone[]>;
  sweepTombstones(before: Date): Promise<number>;

  findIntent(tenantId: string, requestKey: string): Promise<SyncPendingIntent | null>;
  saveIntent(tenantId: string, intent: SyncPendingIntent): Promise<'saved' | 'conflict'>;
  /**
   * Settles an unsettled intent. With `principal`, only the row queued under
   * that exact principal may settle: an unattributed row or another
   * principal's row throws `sync_intent_principal_mismatch` instead of being
   * silently superseded (an account claim must never drop the survivor's
   * queued writes). Without it, the tenant-wide behavior is unchanged.
   */
  settleIntent(
    tenantId: string,
    requestKey: string,
    outcome: SyncPendingOutcome,
    principal?: SyncPrincipal
  ): Promise<SyncPendingIntent | null>;
  /**
   * Unsettled intents, bounded. With `principal`, only rows attributed to
   * that principal are listed — the claim producer's enumeration. Rows
   * without attribution are never guessed into the list.
   */
  listOpenIntents(
    tenantId: string,
    limit: number,
    principal?: SyncPrincipal
  ): Promise<SyncPendingIntent[]>;

  authorizationGeneration(tenantId: string): Promise<string>;
  /** Bumps the generation; every existing cursor becomes stale. */
  bumpAuthorization(tenantId: string, now: Date): Promise<string>;
}

export type SyncSqlValue = SessionSqlValue;
