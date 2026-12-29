/**
 * Sync replica (edge-cloud C batch client half, protocol §5.1 / interfaces.md
 * §9.2) — the page + ack walker a thin client runs against the /api/v1 sync
 * transport.
 *
 * The protocol is executable here, not re-invented:
 * - Baseline: stateless chained snapshot pages (cursor in, nextCursor out);
 *   on the final page the server hands the ONE well-defined baseline cursor,
 *   which the replica commits only after the host applied every page.
 * - Incremental: `incremental/page` serves one page WITHOUT committing; the
 *   replica applies the changes and only then acks via `incremental/commit`
 *   with the `fromCursor` it read as the CAS expectation. `stale` means a
 *   concurrent advance won the race — the loop simply re-reads; a re-served
 *   page may repeat changes, which is legal: deduplication is downstream, by
 *   event correlation (kind+resourceId+version), never a second ledger here.
 * - Bounded: every pull is capped by `maxPages` so a runaway loop cannot pin
 *   the host; `hasMore` in the report tells the host to pull again.
 * - Recovery: a moving snapshot baseline surfaces as `server_refused` with
 *   serverCode `sync_gap` — the host simply calls `pull()` again; since the
 *   baseline was never committed, `status` still reports no cursor and the
 *   walk restarts naturally, with no hidden retry loop inside.
 *
 * Host-neutral: transport is an injected `post(path, body)` (fetch in a
 * browser/Electron, adapters elsewhere); responses are validated against the
 * frozen contracts DTOs. The replica owns no storage: the cursor lives on
 * the server once committed, and the host's `apply` callback is the only
 * place replica-side data is written.
 */
import {
  SYNC_TRANSPORT_PROTOCOL_VERSION,
  syncCheckpointStatusResponseSchema,
  syncCommitResultSchema,
  syncIncrementalPageResponseSchema,
  syncSnapshotPageResponseSchema,
  type SyncChangeDto,
  type SyncCheckpointStatusResponseDto,
  type SyncWatermarkDto
} from '@keeco/contracts';

/** Minimal HTTP slice a host injects; it maps non-2xx to thrown errors. */
export interface SyncReplicaTransport {
  post(path: string, body: unknown): Promise<unknown>;
}

/** Structural mirror of the transport scope DTO (no import of the schema). */
export interface SyncReplicaScope {
  readonly tenantId: string;
  readonly principal: { readonly type: 'user' | 'device' | 'agent'; readonly id: string };
  readonly resourceKind: string;
  readonly resourceId: string;
}

/** Delivered work — the ONLY place replica-side data may be written. */
export type SyncReplicaBatch =
  | {
      readonly kind: 'snapshot';
      readonly snapshotId: string;
      readonly items: readonly unknown[];
      readonly position: string;
    }
  | {
      readonly kind: 'changes';
      readonly fromCursor: string;
      readonly changes: readonly SyncChangeDto[];
    };

export interface SyncReplicaOptions {
  readonly transport: SyncReplicaTransport;
  readonly scope: SyncReplicaScope;
  readonly checkpointId: string;
  /** Applies one delivered batch; the cursor advances only after it resolves. */
  readonly apply: (batch: SyncReplicaBatch) => Promise<void>;
  /** Page budget per pull (default 1000) — a bounded pull, never a spin. */
  readonly maxPages?: number;
}

export interface SyncPullReport {
  readonly mode: 'baseline' | 'incremental';
  readonly pages: number;
  readonly appliedItems: number;
  readonly appliedChanges: number;
  readonly committedCursor: string;
  readonly hasMore: boolean;
  readonly highWater: SyncWatermarkDto;
}

export type SyncReplicaErrorCode =
  | 'transport_failed'
  | 'invalid_response'
  | 'server_refused'
  | 'page_budget'
  | 'missing_advance'
  | 'baseline_overtaken';

export class SyncReplicaError extends Error {
  constructor(
    readonly code: SyncReplicaErrorCode,
    message: string,
    /** Server error code when `server_refused`. */
    readonly serverCode?: string
  ) {
    super(message);
  }
}

interface ErrorEnvelope {
  error?: { code?: unknown };
}

export class SyncReplica {
  private readonly maxPages: number;

  constructor(private readonly options: SyncReplicaOptions) {
    this.maxPages = options.maxPages ?? 1000;
  }

  /** Checkpoint facts (hasCursor false ⇒ a baseline pull is required). */
  async status(): Promise<SyncCheckpointStatusResponseDto> {
    const body = await this.post('/api/v1/sync/status', {
      scope: this.options.scope,
      checkpointId: this.options.checkpointId
    });
    const parsed = syncCheckpointStatusResponseSchema.safeParse(body);
    if (!parsed.success)
      throw new SyncReplicaError('invalid_response', '状态响应未通过校验。');
    return parsed.data;
  }

  /**
   * One full pull cycle: baseline walk when no cursor exists, otherwise an
   * incremental page + ack drain. Applies every batch through the injected
   * callback BEFORE committing its cursor.
   */
  async pull(): Promise<SyncPullReport> {
    const status = await this.status();
    if (!status.hasCursor) return this.pullBaseline();
    if (status.cursor === null)
      throw new SyncReplicaError('invalid_response', 'hasCursor 已置位但没有已存储的游标。');
    return this.pullIncremental(status.cursor);
  }

  private async pullBaseline(): Promise<SyncPullReport> {
    let cursor: string | null = null;
    let pages = 0;
    let appliedItems = 0;
    // Assigned by the first page before any read; a placeholder here would be a
    // dead store (no-useless-assignment) and could mask a reordering bug.
    let highWater: SyncWatermarkDto;
    for (;;) {
      if (pages >= this.maxPages)
        throw new SyncReplicaError('page_budget', '快照超出分页预算。');
      const body = await this.post('/api/v1/sync/snapshot/page', {
        scope: this.options.scope,
        cursor
      });
      const parsed = syncSnapshotPageResponseSchema.safeParse(body);
      if (!parsed.success)
        throw new SyncReplicaError('invalid_response', '快照分页未通过校验。');
      const page = parsed.data;
      // Apply before any commit: the baseline lands only when the replica
      // actually holds every page's items.
      await this.options.apply({
        kind: 'snapshot',
        snapshotId: page.snapshotId,
        items: page.items,
        position: page.position
      });
      appliedItems += page.items.length;
      highWater = page.highWater;
      pages += 1;
      if (page.complete) {
        // The final page carries the one well-defined baseline cursor.
        if (page.nextCursor === null)
          throw new SyncReplicaError(
            'missing_advance',
            '快照结束页缺少基线游标。'
          );
        const ack = await this.post('/api/v1/sync/snapshot/commit-baseline', {
          scope: this.options.scope,
          checkpointId: this.options.checkpointId,
          cursor: page.nextCursor
        });
        const parsedAck = syncCommitResultSchema.safeParse(
          (ack as { result?: unknown } | null)?.result
        );
        if (!parsedAck.success)
          throw new SyncReplicaError('invalid_response', '基线提交确认未通过校验。');
        if (parsedAck.data === 'stale') {
          // A concurrent committer won this checkpoint's baseline CAS. The
          // walk applied a legal full snapshot; the winner's cursor stands.
          // The host re-pulls — `status` now serves the stored cursor and the
          // next cycle runs incremental from it.
          throw new SyncReplicaError(
            'baseline_overtaken',
            '检查点基线已被并发提交。'
          );
        }
        return {
          mode: 'baseline',
          pages,
          appliedItems,
          appliedChanges: 0,
          committedCursor: page.nextCursor,
          hasMore: false,
          highWater
        };
      }
      if (page.nextCursor === null)
        throw new SyncReplicaError(
          'missing_advance',
          '快照分页缺少后续游标。'
        );
      cursor = page.nextCursor;
    }
  }

  private async pullIncremental(current: string): Promise<SyncPullReport> {
    let pages = 0;
    let appliedChanges = 0;
    let committedCursor = current;
    let highWater: SyncWatermarkDto = { value: '', committedAt: '' };
    let hasMore = true;
    while (hasMore) {
      if (pages >= this.maxPages) break; // bounded pull; report hasMore
      let body: unknown;
      try {
        body = await this.post('/api/v1/sync/incremental/page', {
          scope: this.options.scope,
          checkpointId: this.options.checkpointId
        });
      } catch (error) {
        // S06 client half: the server refuses an incremental walk whose
        // checkpoint is older than tombstone retention (deletions were
        // already swept — repairing incrementally would silently miss them),
        // or one whose baseline row is gone. Both are the wire form of the
        // service-level {outcome:'rebuild'}: fall back to a full snapshot
        // walk, which commit-baseline keeps safe under concurrency. Any
        // other refusal stays a refusal.
        if (
          error instanceof SyncReplicaError &&
          (error.serverCode === 'sync_cursor_expired' || error.serverCode === 'sync_cursor_unknown')
        ) {
          return this.pullBaseline();
        }
        throw error;
      }
      const parsed = syncIncrementalPageResponseSchema.safeParse(body);
      if (!parsed.success)
        throw new SyncReplicaError('invalid_response', '增量分页未通过校验。');
      const page = parsed.data;
      highWater = page.highWater;
      hasMore = page.hasMore;
      pages += 1;
      // `fromCursor` is the stored cursor at read time — the authoritative
      // position even when someone else's commit later wins our CAS.
      committedCursor = page.fromCursor;
      if (page.changes.length === 0) continue; // nothing delivered, nothing to ack
      if (page.nextCursor === null)
        throw new SyncReplicaError(
          'missing_advance',
          '增量变更缺少推进游标。'
        );
      // Duplicate delivery is legal (lost ack re-serves the page): the apply
      // callback deduplicates by event correlation, this loop never assumes
      // first-delivery.
      await this.options.apply({
        kind: 'changes',
        fromCursor: page.fromCursor,
        changes: page.changes
      });
      appliedChanges += page.changes.length;
      const ack = await this.post('/api/v1/sync/incremental/commit', {
        scope: this.options.scope,
        checkpointId: this.options.checkpointId,
        expected: page.fromCursor,
        next: page.nextCursor
      });
      const parsedAck = syncCommitResultSchema.safeParse(
        (ack as { result?: unknown } | null)?.result
      );
      if (!parsedAck.success)
        throw new SyncReplicaError('invalid_response', '提交确认未通过校验。');
      if (parsedAck.data === 'stale') {
        // A concurrent advance won the CAS race: re-read from the stored
        // cursor (this iteration applied a legal duplicate).
        hasMore = true;
        continue;
      }
      committedCursor = page.nextCursor;
    }
    return {
      mode: 'incremental',
      pages,
      appliedItems: 0,
      appliedChanges,
      committedCursor,
      hasMore,
      highWater
    };
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    let response: unknown;
    try {
      // Every request this client sends declares its protocol version (§9.2
      // H09 envelope, D batch): absent would mean v1, but an explicit
      // declaration is what makes a mixed-version server's answer precise
      // — and what would surface a future v2 server as a typed refusal
      // (`sync_version_unsupported`) instead of a silent shape mismatch.
      response = await this.options.transport.post(path, {
        ...(body as Record<string, unknown>),
        protocolVersion: SYNC_TRANSPORT_PROTOCOL_VERSION
      });
    } catch (error) {
      throw new SyncReplicaError(
        'transport_failed',
        error instanceof Error ? error.message : '同步传输失败。'
      );
    }
    const envelope = response as ErrorEnvelope | null;
    if (
      envelope !== null &&
      typeof envelope === 'object' &&
      'error' in envelope &&
      envelope.error !== undefined &&
      typeof envelope.error === 'object'
    ) {
      const code = envelope.error.code;
      throw new SyncReplicaError(
        'server_refused',
        '服务器拒绝了同步请求。',
        typeof code === 'string' ? code : undefined
      );
    }
    return response;
  }
}
