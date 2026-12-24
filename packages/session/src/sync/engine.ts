import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import {
  assertCursorBound,
  assertCursorContinuation,
  cursorFor,
  decodeCursor,
  type SyncCursorPayload
} from './cursor.js';
import {
  SYNC_CONFLICT_STRATEGIES,
  SYNC_OFFLINE_WINDOW_MS,
  SYNC_SNAPSHOT_PAGE_LIMIT,
  SYNC_TOMBSTONE_TTL_MS,
  SyncError,
  syncConflict,
  type SyncAuthorizationSnapshot,
  type SyncChange,
  type SyncConflict,
  type SyncDomainPort,
  type SyncIncrementalPage,
  type SyncPendingIntent,
  type SyncPendingOutcome,
  type SyncResourceKind,
  type SyncScope,
  type SyncSnapshotPage,
  type SyncStateStore,
  type SyncTombstone
} from './types.js';

/**
 * EC-05b engine. It composes domain pages with durable cursors, tombstones
 * and offline intents; it never reads a business table itself.
 *
 * Apply order for a caller: fetch page → apply changes idempotently → commit
 * the cursor. Idempotency key is (resourceId, version); a stale commit means
 * another consumer advanced first and the page must be dropped, not re-applied.
 */

export interface SyncEngineOptions {
  now?: () => Date;
  pageLimit?: number;
}

export type SyncPullOutcome =
  | {
      readonly outcome: 'applied';
      readonly changes: readonly SyncChange[];
      readonly highWater: SyncIncrementalPage['highWater'];
      readonly cursor: string | null;
      readonly hasMore: boolean;
    }
  | { readonly outcome: 'stale' }
  | {
      readonly outcome: 'rebuild';
      readonly reason: 'authorization' | 'projection' | 'cursor' | 'expired';
    };

export interface SyncSnapshotResult<T> {
  readonly page: SyncSnapshotPage<T>;
  /** Commits the baseline; null ends the snapshot and enables incremental. */
  readonly cursor: string | null;
  readonly complete: boolean;
}

export class SyncEngine {
  private readonly now: () => Date;
  private readonly limit: number;

  constructor(
    private readonly state: SyncStateStore,
    options: SyncEngineOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.limit = options.pageLimit ?? SYNC_SNAPSHOT_PAGE_LIMIT;
  }

  async authorization(
    scope: SyncScope,
    domain: SyncDomainPort
  ): Promise<SyncAuthorizationSnapshot> {
    return {
      generation: await this.state.authorizationGeneration(scope.tenantId),
      projection: domain.projectionGeneration
    };
  }

  /**
   * One snapshot page. The high-water is frozen by the first page and every
   * later page must stay on it; a moving baseline is a gap, not a merge.
   */
  async snapshotPage<T>(
    scope: SyncScope,
    domain: SyncDomainPort<T>,
    cursor: string | null
  ): Promise<SyncSnapshotResult<T>> {
    const authorization = await this.authorization(scope, domain);
    let frozen: SyncCursorPayload | null = null;
    if (cursor !== null) {
      frozen = decodeCursor(cursor);
      assertCursorBound(frozen, scope, authorization);
    }
    const page = await domain.snapshot(scope, {
      cursor,
      limit: this.limit,
      authorization,
      ...(frozen ? { highWater: { value: frozen.watermark, committedAt: '' } } : {})
    });
    if (frozen) {
      if (page.snapshotId !== frozen.snapshotId || page.highWater.value !== frozen.watermark)
        throw new SyncError('sync_gap', 409, 'Snapshot baseline moved; restart the snapshot');
    }
    const next = page.nextCursor;
    if (next === null) {
      // The snapshot is complete; mint the baseline the incremental stream
      // continues from, so the caller commits one well-defined cursor.
      const baseline = cursorFor(
        scope,
        authorization,
        page.highWater.value,
        page.position,
        undefined,
        page.highWater.ordinal
      );
      return { page, cursor: baseline, complete: true };
    }
    const decoded = decodeCursor(next);
    assertCursorBound(decoded, scope, authorization);
    // A page that hands back a cursor BEHIND the high-water it reports only
    // re-reads; it can never skip a change, so it is not a gap. What escapes
    // the baseline — and what S16 refuses — is a cursor minted PAST its own
    // reported high-water (the late-commit horizon) or a snapshot identity
    // change. Without ordinals there is no safe ordering, so the pre-existing
    // strict equality stands (conservative, never permissive).
    const escapesBaseline =
      decoded.watermarkOrdinal !== undefined && page.highWater.ordinal !== undefined
        ? decoded.watermarkOrdinal > page.highWater.ordinal
        : decoded.watermark !== page.highWater.value;
    if (decoded.snapshotId !== page.snapshotId || escapesBaseline)
      throw new SyncError('sync_gap', 502, 'Snapshot cursor escapes its baseline');
    return { page, cursor: next, complete: false };
  }

  /** One incremental page WITHOUT committing; prefer `pull` for normal use. */
  async incrementalPage<T>(
    scope: SyncScope,
    domain: SyncDomainPort<T>,
    checkpointId: string
  ): Promise<{
    page: SyncIncrementalPage<T>;
    previous: SyncCursorPayload;
    /** The exact stored bytes, used as the CAS expectation on commit. */
    stored: string;
  }> {
    const authorization = await this.authorization(scope, domain);
    let stored: string | null;
    let lastCommitted: Date | null = null;
    if (this.state.cursorState) {
      const record = await this.state.cursorState(scope, checkpointId);
      stored = record === null ? null : record.cursor;
      lastCommitted = record === null ? null : record.updatedAt;
    } else {
      stored = await this.state.readCursor(scope, checkpointId);
    }
    if (stored === null)
      throw new SyncError('sync_cursor_unknown', 409, 'No baseline; run a snapshot first');
    // Deletions older than the tombstone retention have already been swept, so
    // a checkpoint that has not advanced within that window cannot be repaired
    // incrementally: it would silently miss those deletions. Rebuild instead
    // of serving an incomplete stream.
    if (
      lastCommitted !== null &&
      this.now().getTime() - lastCommitted.getTime() >= SYNC_TOMBSTONE_TTL_MS
    )
      throw new SyncError(
        'sync_cursor_expired',
        409,
        'Checkpoint is older than tombstone retention; rebuild from a snapshot'
      );
    let previous: SyncCursorPayload;
    try {
      previous = decodeCursor(stored);
      assertCursorBound(previous, scope, authorization);
    } catch (error) {
      if (
        error instanceof SyncError &&
        (error.code === 'sync_authorization_stale' || error.code === 'sync_projection_stale')
      )
        throw error;
      throw new SyncError('sync_cursor_unknown', 409, 'Stored cursor is no longer readable');
    }
    const page = await domain.incremental(scope, {
      cursor: stored,
      limit: this.limit,
      authorization,
      highWater: { value: previous.watermark, committedAt: '' }
    });
    assertCursorContinuation(previous, page.nextCursor, scope, authorization);
    if (
      previous.watermarkOrdinal !== undefined &&
      page.highWater.ordinal !== undefined &&
      page.highWater.ordinal < previous.watermarkOrdinal
    )
      throw new SyncError('sync_cursor_regression', 502, 'Domain high-water regressed');
    // S16: a domain cursor may never run AHEAD of the high-water the same page
    // reported. The lagging window only works if the watermark stops at
    // `dbNow - maxTransactionDurationMs`; a cursor minted past its own bound is
    // an unproven horizon (the exact late-commit gap), so it is refused here
    // rather than trusted by the pump.
    if (page.nextCursor !== null) {
      const minted = decodeCursor(page.nextCursor);
      if (
        minted.watermarkOrdinal !== undefined &&
        page.highWater.ordinal !== undefined &&
        minted.watermarkOrdinal > page.highWater.ordinal
      )
        throw new SyncError(
          'sync_cursor_regression',
          502,
          'Domain cursor advanced past its reported high-water'
        );
    }
    return { page, previous, stored };
  }

  async commit(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string
  ): Promise<'committed' | 'stale'> {
    return this.state.commitCursor(scope, checkpointId, expected, next, this.now());
  }

  /**
   * Fetch → apply → commit. Authorization/projection changes become an
   * explicit `rebuild` outcome instead of a silent empty stream.
   */
  async pull<T>(
    scope: SyncScope,
    domain: SyncDomainPort<T>,
    checkpointId: string,
    apply: (changes: readonly SyncChange<T>[]) => Promise<void>
  ): Promise<SyncPullOutcome> {
    let page: SyncIncrementalPage<T>;
    let stored: string;
    try {
      ({ page, stored } = await this.incrementalPage(scope, domain, checkpointId));
    } catch (error) {
      if (error instanceof SyncError && error.code === 'sync_authorization_stale')
        return { outcome: 'rebuild', reason: 'authorization' };
      if (error instanceof SyncError && error.code === 'sync_projection_stale')
        return { outcome: 'rebuild', reason: 'projection' };
      if (error instanceof SyncError && error.code === 'sync_cursor_unknown')
        return { outcome: 'rebuild', reason: 'cursor' };
      if (error instanceof SyncError && error.code === 'sync_cursor_expired')
        return { outcome: 'rebuild', reason: 'expired' };
      throw error;
    }
    await apply(page.changes);
    if (page.nextCursor !== null) {
      const committed = await this.commit(scope, checkpointId, stored, page.nextCursor);
      if (committed === 'stale') return { outcome: 'stale' };
    }
    return {
      outcome: 'applied',
      changes: page.changes,
      highWater: page.highWater,
      cursor: page.nextCursor,
      hasMore: page.hasMore
    };
  }

  /** Deletion is a tombstone; it never means "stop syncing" or "clear cache". */
  async recordDeletion(
    scope: SyncScope,
    resourceId: string,
    version: string,
    deletedAt: Date = this.now()
  ): Promise<SyncTombstone> {
    const expiresAt = new Date(deletedAt.getTime() + SYNC_TOMBSTONE_TTL_MS);
    const tombstone: SyncTombstone = {
      tenantId: scope.tenantId,
      resourceKind: scope.resourceKind,
      resourceId,
      version,
      deletedAt: deletedAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    };
    await this.state.recordTombstone(tombstone);
    return tombstone;
  }

  async sweepTombstones(): Promise<number> {
    return this.state.sweepTombstones(this.now());
  }

  /** True while a cursor is still within the documented offline window. */
  offlineWindowOpen(lastSeen: Date): boolean {
    return this.now().getTime() - lastSeen.getTime() <= SYNC_OFFLINE_WINDOW_MS;
  }

  /**
   * Offline intent. Same requestKey + same digest replays the original fact;
   * a different digest under the same key is a conflict and writes nothing
   * (S03), whether the caller is reconnecting or live.
   */
  async enqueueIntent(
    scope: SyncScope,
    input: {
      requestKey: string;
      resourceId: string;
      operation: 'upsert' | 'delete';
      payload: unknown;
    }
  ): Promise<{ outcome: 'queued' | 'replayed' | 'conflict'; intent: SyncPendingIntent }> {
    const digest = `sha256:${createHash('sha256')
      .update(canonicalJson({ resourceKind: scope.resourceKind, ...input }))
      .digest('hex')}`;
    const generation = await this.state.authorizationGeneration(scope.tenantId);
    const existing = await this.state.findIntent(scope.tenantId, input.requestKey);
    if (existing) {
      if (existing.digest !== digest)
        throw new SyncError('sync_conflict', 409, 'requestKey already used with another payload');
      // A queued write carries the grant it was authorized under. After a
      // revocation that grant no longer holds, so the write is superseded and
      // refused — never applied silently under the new generation.
      if (
        !existing.settled &&
        existing.authorizationGeneration !== undefined &&
        existing.authorizationGeneration !== generation
      ) {
        // Settled as the scope principal: a key collision must never let one
        // principal supersede another's queued write.
        await this.state.settleIntent(
          scope.tenantId,
          input.requestKey,
          {
            status: 'superseded',
            result: { reason: 'authorization_changed', generation },
            settledAt: this.now().toISOString()
          },
          scope.principal
        );
        throw new SyncError(
          'sync_authorization_stale',
          409,
          'Queued write was authorized by a superseded grant'
        );
      }
      if (existing.settled?.status === 'superseded')
        throw new SyncError(
          'sync_authorization_stale',
          409,
          'Queued write was superseded; resubmit under the current grant'
        );
      return { outcome: existing.settled ? 'replayed' : 'queued', intent: existing };
    }
    const intent: SyncPendingIntent = {
      requestKey: input.requestKey,
      digest,
      resourceKind: scope.resourceKind,
      resourceId: input.resourceId,
      operation: input.operation,
      payload: input.payload,
      createdAt: this.now().toISOString(),
      authorizationGeneration: generation,
      // Attribution is written at queue time: an account claim must be able
      // to supersede exactly the source principal's pending writes.
      principal: scope.principal
    };
    const saved = await this.state.saveIntent(scope.tenantId, intent);
    if (saved === 'conflict') {
      // A concurrent writer won the key; re-read and enforce digest equality.
      const winner = await this.state.findIntent(scope.tenantId, input.requestKey);
      if (!winner || winner.digest !== digest)
        throw new SyncError('sync_conflict', 409, 'requestKey already used with another payload');
      return { outcome: winner.settled ? 'replayed' : 'queued', intent: winner };
    }
    return { outcome: 'queued', intent };
  }

  /**
   * A reconnecting client asks whether its queued write is still valid. A
   * `stale` decision means the grant changed since it was queued; submitting
   * it will be refused.
   */
  async reconnect(
    scope: SyncScope,
    requestKey: string
  ): Promise<{
    intent: SyncPendingIntent | null;
    decision: 'open' | 'settled' | 'stale' | 'missing';
  }> {
    const intent = await this.state.findIntent(scope.tenantId, requestKey);
    if (!intent) return { intent: null, decision: 'missing' };
    if (intent.settled) return { intent, decision: 'settled' };
    const generation = await this.state.authorizationGeneration(scope.tenantId);
    return {
      intent,
      decision:
        intent.authorizationGeneration !== undefined &&
        intent.authorizationGeneration !== generation
          ? 'stale'
          : 'open'
    };
  }

  async settleIntent(
    scope: SyncScope,
    requestKey: string,
    outcome: Omit<SyncPendingOutcome, 'settledAt'>
  ): Promise<SyncPendingIntent | null> {
    return this.state.settleIntent(
      scope.tenantId,
      requestKey,
      { ...outcome, settledAt: this.now().toISOString() },
      // The engine always acts for the scope principal; a row queued by
      // anyone else (or before attribution existed) is refused loudly rather
      // than settled on the caller's behalf.
      scope.principal
    );
  }

  /**
   * Per-resource conflict policy. Never "newest device clock wins"; equal
   * versions or a clean fast-forward produce no conflict at all.
   */
  resolveConflict(
    resourceKind: SyncResourceKind,
    input: {
      resourceId: string;
      baseVersion: string | null;
      localVersion: string | null;
      remoteVersion: string | null;
    }
  ): SyncConflict | null {
    if (input.localVersion === input.remoteVersion) return null;
    if (input.baseVersion === input.remoteVersion) return null; // only local moved
    if (input.baseVersion === input.localVersion) return null; // only remote moved
    const strategy = SYNC_CONFLICT_STRATEGIES[resourceKind];
    return syncConflict(strategy, {
      resourceKind,
      resourceId: input.resourceId,
      baseVersion: input.baseVersion,
      localVersion: input.localVersion,
      remoteVersion: input.remoteVersion,
      reason:
        input.localVersion === null || input.remoteVersion === null
          ? 'delete_vs_edit'
          : 'divergent_edit'
    });
  }
}

// Re-exported so callers build cursors without importing the internals.
export { cursorFor, decodeCursor };
