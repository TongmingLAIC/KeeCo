/**
 * EC-05 read-only cross-host status view (A05 presentation).
 *
 * The desktop/web/cloud acceptance surfaces need to show sync state and the
 * conflicts that will need a human decision, without becoming a second sync
 * authority. This module is a pure reader: it never commits a cursor, never
 * settles or replays an intent, never revives an expired tombstone and never
 * re-binds a cursor after a claim. Every displayed fact comes from durable
 * state owned elsewhere (`SyncStateStore`, `HandoffStore`).
 *
 * Scope discipline: checkpoints are read under the *caller's* scope binding,
 * so a cursor committed for another principal can never be surfaced here.
 * Intents now carry the principal that queued them (account-claim binding),
 * but this view deliberately keeps listing the TENANT queue (counts, and
 * per-resource matches when the caller names a resource): it reports sync
 * health, not "this principal's private pending list". Listing by principal
 * is available to the claim producer, which is the caller that must never
 * guess whose write it is superseding.
 */

import { decodeCursor } from './cursor.js';
import {
  SYNC_CONFLICT_STRATEGIES,
  SYNC_OFFLINE_WINDOW_MS,
  SYNC_TOMBSTONE_TTL_MS,
  type SyncConflictStrategy,
  type SyncPendingIntent,
  type SyncResourceKind,
  type SyncScope,
  type SyncStateStore,
  type SyncTombstone
} from './types.js';
import type { HandoffRecord, HandoffStore } from './handoff.js';

export interface SyncStatusCheckpointRequest {
  /** Checkpoint id as committed by `SyncService.commitBaseline`. */
  readonly id: string;
  /** Resource the stream belongs to; enables per-resource intent matching. */
  readonly resourceId?: string;
  /** Last time this store pulled; drives the EC-05 30-day offline window. */
  readonly lastSeen?: Date;
}

export interface SyncStatusHandoffRequest {
  /**
   * Every sync resource kind may be named (interfaces.md §9.10 DTO ruling):
   * the lookup answers `[]` for kinds that can never hold a chain. Only
   * `HandoffRecord` (the stored fact) stays limited to session/document/
   * artifact.
   */
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
}

export interface SyncStatusViewRequest {
  readonly scope: SyncScope;
  readonly checkpoints: readonly SyncStatusCheckpointRequest[];
  readonly handoffs?: readonly SyncStatusHandoffRequest[];
  /** Bounded tenant queue read; defaults to 200. */
  readonly limit?: number;
}

export interface SyncCheckpointView {
  readonly checkpointId: string;
  readonly resourceId: string | null;
  readonly hasCursor: boolean;
  /**
   * Generation the cursor was committed under. `null` when there is no
   * cursor, or when the stored value cannot be decoded (corruption or an
   * older format) — in both cases the client must snapshot again.
   */
  readonly cursorAuthorizationGeneration: string | null;
  /** Committed watermark, for display only; never trusted as authority. */
  readonly watermark: string | null;
  /** Current-generation mismatch: the next pull will rebuild. */
  readonly stale: boolean;
  readonly undecodable: boolean;
  /**
   * Last durable commit of this checkpoint, when the store can report it.
   * Display only: never an authority over what the client may apply.
   */
  readonly lastCommittedAt: string | null;
  /**
   * Older than tombstone retention, so the swept deletions can no longer be
   * delivered incrementally; the next pull must rebuild from a snapshot.
   */
  readonly expired: boolean;
  readonly offlineWindow: {
    readonly open: boolean;
    readonly expiresAt: string | null;
  };
}

export interface SyncIntentView {
  readonly requestKey: string;
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly operation: 'upsert' | 'delete';
  readonly createdAt: string;
  readonly authorizationGeneration: string | null;
  /** Queued under an older authorization generation: replay would supersede. */
  readonly superseded: boolean;
}

export interface SyncTombstoneView {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly deletedAt: string;
  readonly expiresAt: string;
  /** Past the 90-day retention: dropped from delivery, never resurrected. */
  readonly expired: boolean;
}

export interface SyncHandoffView {
  readonly transferId: string;
  readonly resourceKind: HandoffRecord['resourceKind'];
  readonly resourceId: string;
  readonly phase: HandoffRecord['phase'];
  readonly epoch: number;
  readonly revision: number;
  readonly updatedAt: string;
  readonly supersededBy: string | null;
  readonly finalCursor: string | null;
  readonly failClosed: boolean;
}

export interface SyncStatusView {
  readonly tenantId: string;
  readonly principal: { readonly type: string; readonly id: string };
  readonly authorizationGeneration: string;
  readonly conflictStrategies: Readonly<Record<SyncResourceKind, SyncConflictStrategy>>;
  readonly checkpoints: readonly SyncCheckpointView[];
  /** Tenant-wide durable queues — counts only, never attributed to a person. */
  readonly queues: {
    readonly pendingIntents: number;
    readonly tombstones: number;
    readonly limit: number;
  };
  /** Matches for the resource ids the caller named in `checkpoints`. */
  readonly pendingIntents: readonly SyncIntentView[];
  readonly tombstones: readonly SyncTombstoneView[];
  readonly handoffs: readonly SyncHandoffView[];
  readonly offlineWindowMs: number;
  readonly tombstoneTtlMs: number;
  readonly generatedAt: string;
}

export interface SyncStatusViewerOptions {
  readonly state: SyncStateStore;
  readonly handoff: HandoffStore;
  readonly now?: () => Date;
}

export class SyncStatusViewer {
  private readonly now: () => Date;

  constructor(private readonly options: SyncStatusViewerOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async describe(request: SyncStatusViewRequest): Promise<SyncStatusView> {
    const now = this.now();
    const limit = Math.max(1, request.limit ?? 200);
    const generation = await this.options.state.authorizationGeneration(request.scope.tenantId);
    const checkpoints: SyncCheckpointView[] = [];
    for (const checkpoint of request.checkpoints) {
      checkpoints.push(await this.checkpoint(request.scope, checkpoint, generation, now));
    }
    const open = await this.options.state.listOpenIntents(request.scope.tenantId, limit);
    const tombstones = await this.options.state.listTombstones(
      request.scope.tenantId,
      request.scope.resourceKind,
      new Date(0).toISOString(),
      limit
    );
    const named = new Set(
      checkpoints
        .map((entry) => entry.resourceId)
        .filter((value): value is string => value !== null)
    );
    const intentViews = open
      .filter((intent) => named.has(intent.resourceId))
      .map((intent) => intentView(intent, generation));
    const tombstoneViews = tombstones
      .filter((tombstone) => named.has(tombstone.resourceId))
      .map((tombstone) => tombstoneView(tombstone, now));
    const handoffs: SyncHandoffView[] = [];
    for (const entry of request.handoffs ?? []) {
      const records = await this.options.handoff.listByResource(
        request.scope.tenantId,
        entry.resourceKind,
        entry.resourceId
      );
      handoffs.push(...records.map(handoffView));
    }
    return {
      tenantId: request.scope.tenantId,
      principal: {
        type: request.scope.principal.type,
        id: request.scope.principal.id
      },
      authorizationGeneration: generation,
      conflictStrategies: SYNC_CONFLICT_STRATEGIES,
      checkpoints,
      queues: {
        pendingIntents: open.length,
        tombstones: tombstones.length,
        limit
      },
      pendingIntents: intentViews,
      tombstones: tombstoneViews,
      handoffs,
      offlineWindowMs: SYNC_OFFLINE_WINDOW_MS,
      tombstoneTtlMs: SYNC_TOMBSTONE_TTL_MS,
      generatedAt: now.toISOString()
    };
  }

  private async checkpoint(
    scope: SyncScope,
    request: SyncStatusCheckpointRequest,
    generation: string,
    now: Date
  ): Promise<SyncCheckpointView> {
    const checkpointScope = {
      ...scope,
      resourceId: request.resourceId ?? scope.resourceId
    };
    let cursor: string | null;
    let lastCommitted: Date | null = null;
    if (this.options.state.cursorState) {
      const record = await this.options.state.cursorState(checkpointScope, request.id);
      cursor = record === null ? null : record.cursor;
      lastCommitted = record === null ? null : record.updatedAt;
    } else cursor = await this.options.state.readCursor(checkpointScope, request.id);
    let cursorGeneration: string | null = null;
    let watermark: string | null = null;
    let undecodable = false;
    if (cursor !== null) {
      try {
        const payload = decodeCursor(cursor);
        cursorGeneration = payload.authorization;
        watermark = payload.watermark;
      } catch {
        // Status must never fail the whole view because one durable cursor is
        // corrupt. Report it as needing a rebuild instead.
        undecodable = true;
      }
    }
    const lastSeen = request.lastSeen ?? null;
    return {
      checkpointId: request.id,
      resourceId: request.resourceId ?? null,
      hasCursor: cursor !== null,
      cursorAuthorizationGeneration: cursorGeneration,
      watermark,
      stale: cursor !== null && (undecodable || cursorGeneration !== generation),
      undecodable,
      lastCommittedAt: lastCommitted === null ? null : lastCommitted.toISOString(),
      expired:
        lastCommitted !== null && now.getTime() - lastCommitted.getTime() >= SYNC_TOMBSTONE_TTL_MS,
      offlineWindow: {
        open: lastSeen !== null && now.getTime() - lastSeen.getTime() <= SYNC_OFFLINE_WINDOW_MS,
        expiresAt:
          lastSeen === null
            ? null
            : new Date(lastSeen.getTime() + SYNC_OFFLINE_WINDOW_MS).toISOString()
      }
    };
  }
}

const intentView = (intent: SyncPendingIntent, generation: string): SyncIntentView => {
  const queued = intent.authorizationGeneration ?? null;
  return {
    requestKey: intent.requestKey,
    resourceKind: intent.resourceKind,
    resourceId: intent.resourceId,
    operation: intent.operation,
    createdAt: intent.createdAt,
    authorizationGeneration: queued,
    superseded: queued !== null && queued !== generation
  };
};

const tombstoneView = (tombstone: SyncTombstone, now: Date): SyncTombstoneView => ({
  resourceKind: tombstone.resourceKind,
  resourceId: tombstone.resourceId,
  deletedAt: tombstone.deletedAt,
  expiresAt: tombstone.expiresAt,
  expired: now.getTime() > new Date(tombstone.expiresAt).getTime()
});

const handoffView = (record: HandoffRecord): SyncHandoffView => ({
  transferId: record.transferId,
  resourceKind: record.resourceKind,
  resourceId: record.resourceId,
  phase: record.phase,
  epoch: record.epoch,
  revision: record.revision,
  updatedAt: record.updatedAt,
  supersededBy: record.supersededBy,
  finalCursor: record.finalCursor,
  failClosed: record.aborted !== null || record.supersededBy !== null
});
