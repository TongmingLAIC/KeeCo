import { sha256BytesHex } from '@keeco/contracts/sha256';
import type { Context, Plugin } from '@keeco/cordis';
import { mintWriterFence } from '@keeco/harness';
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionLogOffset,
  SessionOwnershipLostError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
  type Session,
  type SessionAccess,
  type SessionEvent,
  type SessionHandle,
  type SessionHandleReadResult,
  type SessionHeader,
  type SessionId,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceSnapshot
} from '@keeco/harness/runtime/session';
import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { migrateSessionLogs } from './runtime-session-schema.js';
import { uncommittedSessionSuffix } from './session-append-replay.js';
import { encodeSessionEvent } from './session-event-codec.js';
import { readSessionEvents, sessionAppendKey, type SessionOwnership } from './session-log.js';

export {
  agentSessionEventsTable,
  agentSessionLogsTable,
  type SessionOwnership
} from './session-log.js';

export interface SessionPersistenceOptions {
  readonly engine: StorageEngine;
  readonly ownership: SessionOwnership;
  /** `mapping-lease`: the row lease of a standalone log, renewed by its writes. Default 30s. */
  readonly leaseMs?: number;
  /** The schema a host applies before first use. */
  readonly prepare?: () => Promise<void>;
  /** `exclusive-file`: registers a barrier the database runs before it closes; returns its remover. */
  readonly beforeClose?: (drain: () => Promise<void>) => () => void;
}

const READ_LIMIT = 10_000;
const BYTE_LIMIT = 16 * 1024 * 1024;
const LOG_COLUMNS = `runtime_session_id, tenant_id, run_id, publication_id, writer_fence, header,
  inherited_event_count, event_count, revision, lease_expires_at`;

interface LogRow {
  readonly tenantId: string;
  readonly runId: string;
  readonly publicationId: string;
  readonly writerFence: string | null;
  readonly header: SessionHeader;
  readonly inheritedEventCount: number;
  readonly eventCount: number;
  readonly leaseExpiresAt: string | null;
}

/** The live mapping facts a run-bound write must still match. */
interface MappingFacts {
  readonly tenantId: string;
  readonly runId: string;
  readonly publicationId: string;
  readonly writerFence: string;
  readonly releasedAt: string | null;
  readonly leaseExpiresAt: string | null;
}

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function logRow(row: Record<string, EngineValue>): LogRow {
  return {
    tenantId: String(row['tenant_id']),
    runId: String(row['run_id']),
    publicationId: String(row['publication_id']),
    writerFence: text(row['writer_fence']),
    header: JSON.parse(String(row['header'])) as SessionHeader,
    inheritedEventCount: Number(row['inherited_event_count']),
    eventCount: Number(row['event_count']),
    leaseExpiresAt: text(row['lease_expires_at'])
  };
}

const after = (instant: string | null, now: string): boolean =>
  instant !== null && Date.parse(instant) > Date.parse(now);

const plus = (now: string, ms: number): string => new Date(Date.parse(now) + ms).toISOString();

/**
 * One open channel onto a stored log. Its fence or write token is the one it
 * was opened with and never re-read, so a stale process cannot borrow the
 * next holder's; `storedCount` advances only on committed appends.
 */
class SqlSessionHandle implements SessionHandle {
  closed = false;
  storedCount: number;
  /** Flushed or appended: a flushed empty mapping-lease log stays stored. */
  materialized: boolean;
  recoveryFloor?: () => Promise<number | undefined>;

  constructor(
    private readonly store: SqlSessionPersistence,
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    readonly access: SessionAccess,
    private readonly fence: string,
    storedCount: number
  ) {
    this.storedCount = storedCount;
    this.materialized = storedCount > 0;
    if (store.ownership === 'mapping-lease')
      this.recoveryFloor = () => {
        this.check('recoveryFloor');
        return store.recoveryFloor(this);
      };
  }

  check(operation: string, write = false): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation);
    if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation);
  }

  async read(
    offset?: number,
    length?: number,
    options?: { signal?: AbortSignal }
  ): Promise<SessionHandleReadResult> {
    this.check('read');
    options?.signal?.throwIfAborted();
    return { eventState: 'detached', events: await this.store.readLog(this, offset, length) };
  }

  async append(events: readonly SessionEvent[], options?: { signal?: AbortSignal }): Promise<void> {
    this.check('append', true);
    options?.signal?.throwIfAborted();
    const batch = materializeAppendBatch(events);
    this.storedCount = Math.max(this.storedCount, await this.store.appendUnderFence(this, batch));
    this.materialized = true;
  }

  async flush(options?: { signal?: AbortSignal }): Promise<void> {
    this.check('flush', true);
    options?.signal?.throwIfAborted();
    await this.store.drain?.(this.id);
    await this.store.materialize(this);
    this.materialized = true;
  }

  async readCheckpoint(): Promise<{ seq: number; data: Uint8Array } | null> {
    this.check('readCheckpoint');
    return this.store.readCheckpoint(this);
  }

  async writeCheckpoint(checkpoint: { seq: number; data: Uint8Array }): Promise<void> {
    this.check('writeCheckpoint', true);
    await this.store.writeCheckpoint(this, checkpoint);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.store.release(this);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  writerFence(): string {
    return this.fence;
  }

  observedStoredCount(): number {
    return this.storedCount;
  }

  /** Adopts a count an external fenced writer committed; never rewinds. */
  advanceStoredCount(throughSeq: number): void {
    if (throughSeq > this.storedCount) {
      this.storedCount = throughSeq;
      this.materialized = true;
    }
  }

  markMaterialized(): void {
    this.materialized = true;
  }
}

const startedOwners = new WeakSet<StorageEngine>();

/**
 * The session persistence of every host over `agent_session_logs` and
 * `agent_session_events`. A log's events and its count commit together, so
 * no torn tail is ever observable, and every write re-verifies its owner
 * against the stored facts in the transaction that commits it.
 *
 * `mapping-lease` (Web): a run-bound log's `writer_fence` is the fence of its
 * `agent_session_mappings` row, and each write requires that mapping to still
 * name the fence with a live lease on the database clock, so the session
 * write dies with the run writer. Opening for write rebinds the log to the
 * current mapping fence. A standalone log carries its own fence and a lease
 * renewed by its writes, taken over once the lease lapses. A stored log whose
 * publication or tenant differs from the mapping's is refused. A log that
 * never stored an event is adopted by the next create and removed by a
 * handle that closes without appending or flushing.
 *
 * `exclusive-file` (desktop, mobile): the host owns the database file alone.
 * A write handle sets its own token where `writer_fence` is NULL, appends
 * under `sessionAppendKey`, and clears it on close; a log never flushed or
 * appended is removed on close and is not listed. A new file owner retires
 * whatever the previous process left unmaterialized and its write tokens.
 */
export class SqlSessionPersistence extends SessionPersistence {
  /** `exclusive-file`: commits a session's buffered live events through its write handle. */
  drain: ((id: SessionId) => Promise<void>) | undefined;
  readonly engine: StorageEngine;
  readonly ownership: SessionOwnership;
  private readonly leaseMs: number;
  /** `exclusive-file`: every open handle, closed before the database closes. */
  private readonly handles = new Set<SqlSessionHandle>();
  private readonly writeHandles = new Map<string, SqlSessionHandle>();

  constructor(
    ctx: Context,
    private readonly options: SessionPersistenceOptions
  ) {
    super(ctx);
    this.engine = options.engine;
    this.ownership = options.ownership;
    this.leaseMs = options.leaseMs ?? 30_000;
    if (this.exclusive) {
      const drain = async () => {
        const results = await Promise.allSettled([...this.handles].map((handle) => handle.close()));
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((failure) => failure.reason),
            'sqlite_session_close_failed'
          );
      };
      const unregister = options.beforeClose?.(drain);
      ctx.effect(
        () => async () => {
          await drain();
          unregister?.();
        },
        'session-persistence'
      );
    }
  }

  private get exclusive(): boolean {
    return this.ownership === 'exclusive-file';
  }

  async initialize(): Promise<void> {
    const { engine, prepare } = this.options;
    if (!this.exclusive) {
      await prepare?.();
      return;
    }
    await engine.coordinate('runtime-sessions:initialize', async () => {
      await prepare?.();
      if (startedOwners.has(engine)) return;
      // Only a new exclusive file owner gets here. A previous process can no
      // longer issue SQL, so its stale write tokens may be retired safely.
      await engine.transaction([
        { sql: 'DELETE FROM agent_session_logs WHERE materialized = ?', params: [0] },
        { sql: 'UPDATE agent_session_logs SET writer_fence = NULL' }
      ]);
      startedOwners.add(engine);
    });
  }

  override async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions
  ): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    const meta = materializeCreateHeader(header);
    assertStoredId(meta.id, meta);
    assertVersion(meta);
    return this.exclusive ? this.createExclusive(meta, options) : this.createLeased(meta, options);
  }

  private async createExclusive(
    meta: SessionHeader,
    options: SessionPersistenceCreateOptions | undefined
  ): Promise<SessionHandle> {
    const inherited = options?.inheritedEventCount ?? SessionLogOffset(0);
    if (
      (!meta.isSeeded && inherited !== 0) ||
      (meta.isSeeded && options?.inheritedEventCount === undefined)
    )
      throw Error('session_inherited_count_invalid');
    const token = newEntityId();
    const now = await this.engine.now();
    const { rows } = await this.engine.query(
      `INSERT INTO agent_session_logs
         (runtime_session_id, writer_fence, header, inherited_event_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (runtime_session_id) DO NOTHING RETURNING runtime_session_id`,
      [meta.id, token, JSON.stringify(meta), inherited, now, now]
    );
    if (!rows.length) throw new SessionAlreadyExistsError(meta.id);
    return this.track(new SqlSessionHandle(this, meta.id, meta, inherited, 'write', token, 0));
  }

  private async createLeased(
    meta: SessionHeader,
    options: SessionPersistenceCreateOptions | undefined
  ): Promise<SessionHandle> {
    const key = String(meta.id);
    const inherited = options?.inheritedEventCount ?? 0;
    if (meta.isSeeded !== inherited > 0)
      throw new Error(
        `session ${key} create refused: header.isSeeded=${String(meta.isSeeded)} does not match inheritedEventCount=${inherited}`
      );
    const document = JSON.stringify(meta);
    const fence = await this.engine.transact(async (tx) => {
      const now = await tx.now();
      const mapping = await this.mappingOf(tx, key);
      const existing = await this.holdLog(tx, key);
      if (existing) {
        // A stored log with no events never materialized: the current live
        // holder adopts it instead of dead-locking on SessionAlreadyExistsError.
        if (existing.eventCount > 0) throw new SessionAlreadyExistsError(meta.id);
        if (mapping) {
          this.assertMappingServesLog(meta.id, existing, mapping);
          if (!this.mappingLive(mapping, now)) throw new SessionOwnershipLostError(meta.id);
          await tx.query(
            `UPDATE agent_session_logs
                SET tenant_id = ?, run_id = ?, publication_id = ?, writer_fence = ?, header = ?,
                    inherited_event_count = ?, lease_expires_at = NULL, updated_at = ?
              WHERE runtime_session_id = ?`,
            [
              mapping.tenantId,
              mapping.runId,
              mapping.publicationId,
              mapping.writerFence,
              document,
              inherited,
              now,
              key
            ]
          );
          return mapping.writerFence;
        }
        // A standalone empty log is taken over only once its owner's lease lapsed.
        if (after(existing.leaseExpiresAt, now)) throw new SessionAlreadyOwnedError(meta.id);
        const minted = mintWriterFence('session');
        await tx.query(
          `UPDATE agent_session_logs
              SET writer_fence = ?, header = ?, inherited_event_count = ?, lease_expires_at = ?,
                  updated_at = ?
            WHERE runtime_session_id = ?`,
          [minted, document, inherited, plus(now, this.leaseMs), now, key]
        );
        return minted;
      }
      const lineage = mapping
        ? [mapping.tenantId, mapping.runId, mapping.publicationId, mapping.writerFence]
        : ['', '', '', mintWriterFence('session')];
      if (mapping && !this.mappingLive(mapping, now)) throw new SessionOwnershipLostError(meta.id);
      await tx.query(
        `INSERT INTO agent_session_logs
           (runtime_session_id, tenant_id, run_id, publication_id, writer_fence, header,
            inherited_event_count, event_count, revision, lease_expires_at, created_at, updated_at,
            materialized)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
        [
          key,
          ...lineage,
          document,
          inherited,
          mapping ? null : plus(now, this.leaseMs),
          now,
          now,
          0
        ]
      );
      return lineage[3]!;
    });
    return this.track(
      new SqlSessionHandle(this, meta.id, meta, inherited as SessionLogOffset, 'write', fence, 0)
    );
  }

  override async open(
    id: SessionId,
    access: SessionAccess,
    options?: { signal?: AbortSignal }
  ): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    return this.exclusive
      ? this.engine.coordinate(sessionAppendKey(id), () => this.openExclusive(id, access))
      : this.openLeased(id, access);
  }

  private async openExclusive(id: SessionId, access: SessionAccess): Promise<SessionHandle> {
    const row = await this.readRow(id);
    if (!row) throw new SessionPersistenceNotFoundError(id);
    assertStoredId(id, row.header);
    assertVersion(row.header);
    const token = access === 'write' ? newEntityId() : '';
    if (
      access === 'write' &&
      !(
        await this.engine.query(
          `UPDATE agent_session_logs SET writer_fence = ?
            WHERE runtime_session_id = ? AND writer_fence IS NULL RETURNING runtime_session_id`,
          [token, id]
        )
      ).rows.length
    )
      throw new SessionAlreadyOwnedError(id);
    return this.track(
      new SqlSessionHandle(
        this,
        id,
        row.header,
        SessionLogOffset(row.inheritedEventCount),
        access,
        token,
        row.eventCount
      )
    );
  }

  private async openLeased(id: SessionId, access: SessionAccess): Promise<SessionHandle> {
    const key = String(id);
    const row = await this.readRow(key);
    if (!row) throw new SessionPersistenceNotFoundError(id);
    assertStoredId(id, row.header);
    assertVersion(row.header);
    if (access === 'read')
      return this.track(
        new SqlSessionHandle(
          this,
          row.header.id,
          row.header,
          row.inheritedEventCount as SessionLogOffset,
          'read',
          '',
          row.eventCount
        )
      );
    if (this.writeHandles.has(key)) throw new SessionAlreadyOwnedError(id);
    const { fence, locked } = await this.engine.transact(async (tx) => {
      const locked = await this.holdLog(tx, key);
      if (!locked) throw new SessionPersistenceNotFoundError(id);
      const now = await tx.now();
      if (locked.runId !== '') {
        const mapping = await this.mappingOf(tx, key, locked.runId);
        if (!mapping) throw new SessionOwnershipLostError(id);
        this.assertMappingServesLog(id, locked, mapping);
        if (!this.mappingLive(mapping, now)) throw new SessionOwnershipLostError(id);
        // The mapping is the single authority: rebinding the stored fence to
        // its current fence is what fails the old holder's next write.
        await tx.query(
          `UPDATE agent_session_logs SET writer_fence = ?, lease_expires_at = NULL, updated_at = ?
            WHERE runtime_session_id = ?`,
          [mapping.writerFence, now, key]
        );
        return { fence: mapping.writerFence, locked };
      }
      if (after(locked.leaseExpiresAt, now)) throw new SessionAlreadyOwnedError(id);
      const minted = mintWriterFence('session');
      await tx.query(
        `UPDATE agent_session_logs SET writer_fence = ?, lease_expires_at = ?, updated_at = ?
          WHERE runtime_session_id = ?`,
        [minted, plus(now, this.leaseMs), now, key]
      );
      return { fence: minted, locked };
    });
    return this.track(
      new SqlSessionHandle(
        this,
        locked.header.id,
        locked.header,
        locked.inheritedEventCount as SessionLogOffset,
        'write',
        fence,
        locked.eventCount
      )
    );
  }

  override async flush(): Promise<void> {
    const writers = [...this.writeHandles.values()];
    const results = await Promise.allSettled(writers.map((handle) => handle.flush()));
    const failed = writers.filter((_, index) => results[index]!.status === 'rejected');
    if (failed.length)
      throw new AggregateError(
        results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
        `session persistence flush failed for ${failed.map((handle) => String(handle.id)).join(', ')}`
      );
  }

  override async stat(
    id: SessionId,
    options?: { signal?: AbortSignal }
  ): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted();
    const row = (
      await this.engine.query(
        `SELECT header, event_count, revision FROM agent_session_logs
          WHERE runtime_session_id = ?${this.exclusive ? ' AND materialized = ?' : ''}`,
        this.exclusive ? [id, 1] : [id]
      )
    ).rows[0];
    return row && this.snapshotOf(row);
  }

  override async list(options?: {
    signal?: AbortSignal;
  }): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted();
    const { rows } = await this.engine.query(
      `SELECT header, event_count, revision FROM agent_session_logs${
        this.exclusive ? ' WHERE materialized = ? ORDER BY runtime_session_id LIMIT 10001' : ''
      }`,
      this.exclusive ? [1] : []
    );
    return rows.map((row) => this.snapshotOf(row));
  }

  /** The active in-process write handle for one session, if any. */
  activeWriteHandle(sessionId: string): SqlSessionHandle | undefined {
    return this.writeHandles.get(sessionId);
  }

  /**
   * The run ledger appended events beside this backend's write handle:
   * advance the handle's stored cursor so its next batch continues from the
   * externally committed count instead of re-presenting a stored seq.
   */
  override observeExternalAppend(id: SessionId, throughSeq: number): void {
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0)
      throw new Error(
        `observed external append for session ${String(id)} carries an invalid stored count ${String(throughSeq)}`
      );
    this.writeHandles.get(String(id))?.advanceStoredCount(throughSeq);
  }

  /**
   * Appends one contiguous batch and returns the stored count after it. The
   * commit re-verifies the handle's owner and compare-and-sets the count it
   * decided on; a lost commit acknowledgement replays only byte-equivalent
   * events.
   */
  async appendUnderFence(
    handle: SqlSessionHandle,
    batch: readonly SessionEvent[]
  ): Promise<number> {
    const append = () => this.commitAppend(handle, batch);
    return this.exclusive ? this.engine.coordinate(sessionAppendKey(handle.id), append) : append();
  }

  private async commitAppend(
    handle: SqlSessionHandle,
    batch: readonly SessionEvent[]
  ): Promise<number> {
    const key = String(handle.id);
    for (let attempt = 1; ; attempt++) {
      const row = await this.readRow(key);
      if (!row)
        throw this.exclusive
          ? new SessionOwnershipLostError(handle.id)
          : new SessionPersistenceNotFoundError(handle.id);
      const now = await this.engine.now();
      if (!this.exclusive) await this.assertLeasedWriter(handle, row, now, false);
      const count = row.eventCount;
      const stored =
        batch.length && Number(batch[0]!.seq) < count
          ? await readSessionEvents(
              (sql, params) => this.engine.query(sql, params),
              key,
              Number(batch[0]!.seq),
              Math.min(count, Number(batch.at(-1)!.seq) + 1)
            )
          : [];
      const suffix = uncommittedSessionSuffix(handle.id, batch, count, stored);
      if (this.exclusive) validateStoredEvents(handle.header, [...batch]);
      try {
        await this.engine.transaction([
          ...this.writerHold(handle, row, now),
          ...insertEvents(key, suffix),
          {
            sql: `UPDATE agent_session_logs
                     SET event_count = ?, revision = revision + ?, materialized = ?, updated_at = ?
                   WHERE runtime_session_id = ?`,
            params: [count + suffix.length, suffix.length ? 1 : 0, 1, now, key]
          }
        ]);
        return count + suffix.length;
      } catch (error) {
        if (!(error instanceof StorageEngineError) || error.code !== 'engine_expectation_failed')
          throw error;
        // Another writer of this fence's log committed first: decide again on its count.
        const current = await this.readRow(key);
        if (
          attempt < 8 &&
          current?.writerFence === handle.writerFence() &&
          current.eventCount !== count
        )
          continue;
        throw new SessionOwnershipLostError(handle.id);
      }
    }
  }

  /**
   * The first statements of a write's batch: they take the log row first, so
   * mixed versions of a host exclude each other, and hold the batch to the
   * owner and the count it was decided on.
   */
  private writerHold(handle: SqlSessionHandle, row: LogRow, now: string): EngineStatement[] {
    const key = String(handle.id);
    const owner = 'runtime_session_id = ? AND writer_fence = ? AND run_id = ? AND event_count = ?';
    const ownerParams = [key, handle.writerFence(), row.runId, row.eventCount];
    if (!this.exclusive && row.runId === '')
      return [
        {
          sql: `UPDATE agent_session_logs SET lease_expires_at = ?, updated_at = ? WHERE ${owner}`,
          params: [plus(now, this.leaseMs), now, ...ownerParams],
          expectRows: 1
        }
      ];
    return [
      {
        sql: `UPDATE agent_session_logs SET event_count = event_count WHERE ${owner}`,
        params: ownerParams,
        expectRows: 1
      },
      ...(this.exclusive ? [] : [{ ...this.liveMapping(handle, row.runId, now), expectRows: 1 }])
    ];
  }

  private liveMapping(handle: SqlSessionHandle, runId: string, now: string): EngineStatement {
    return {
      sql: `SELECT run_id FROM agent_session_mappings
             WHERE run_id = ? AND runtime_session_id = ? AND writer_fence = ?
               AND released_at IS NULL AND lease_expires_at > ?`,
      params: [runId, String(handle.id), handle.writerFence(), now]
    };
  }

  /** The run-bound write dies with the run writer; checked on the database clock. */
  private async assertLeasedWriter(
    handle: SqlSessionHandle,
    row: LogRow,
    now: string,
    standaloneLease: boolean
  ): Promise<void> {
    if (row.writerFence !== handle.writerFence()) throw new SessionOwnershipLostError(handle.id);
    if (row.runId !== '') {
      const { sql, params } = this.liveMapping(handle, row.runId, now);
      if ((await this.engine.query(sql, params)).rows.length !== 1)
        throw new SessionOwnershipLostError(handle.id);
    } else if (standaloneLease && row.leaseExpiresAt !== null && !after(row.leaseExpiresAt, now))
      throw new SessionOwnershipLostError(handle.id);
  }

  /** The flush barrier: appends are durable once committed, so it confirms the owner and stores the log. */
  async materialize(handle: SqlSessionHandle): Promise<void> {
    const key = String(handle.id);
    if (!this.exclusive) {
      const row = await this.readRow(key);
      if (!row) throw new SessionPersistenceNotFoundError(handle.id);
      await this.assertLeasedWriter(handle, row, await this.engine.now(), true);
      return;
    }
    await this.ownerBatch(handle, [
      {
        sql: 'UPDATE agent_session_logs SET materialized = ? WHERE runtime_session_id = ? AND writer_fence = ?',
        params: [1, key, handle.writerFence()],
        expectRows: 1
      }
    ]);
  }

  private async ownerBatch(handle: SqlSessionHandle, statements: EngineStatement[]): Promise<void> {
    try {
      await this.engine.transaction(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new SessionOwnershipLostError(handle.id);
      throw error;
    }
  }

  async readLog(
    handle: SqlSessionHandle,
    offset: number | undefined,
    length: number | undefined
  ): Promise<SessionEvent[]> {
    const key = String(handle.id);
    const count = Number(
      (
        await this.engine.query(
          'SELECT event_count FROM agent_session_logs WHERE runtime_session_id = ?',
          [key]
        )
      ).rows[0]?.['event_count'] ?? 0
    );
    let from: number;
    let to: number;
    if (this.exclusive) {
      from = offset ?? 0;
      const size = length ?? READ_LIMIT;
      if (
        !Number.isSafeInteger(from) ||
        from < 0 ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > READ_LIMIT
      )
        throw Error('session_read_budget_exceeded');
      to = Math.min(from + size, count);
    } else {
      from = Math.max(0, offset ?? 0);
      const size = Math.min(
        length === undefined ? READ_LIMIT + 1 : Math.max(0, length),
        READ_LIMIT + 1
      );
      to = Math.min(from + size, count);
      if (to - from > READ_LIMIT) throw new Error('session_read_budget_exceeded');
    }
    const stored = await readSessionEvents(
      (sql, params) => this.engine.query(sql, params),
      key,
      from,
      to
    );
    if (!this.exclusive && new TextEncoder().encode(JSON.stringify(stored)).byteLength > BYTE_LIMIT)
      throw new Error('session_read_budget_exceeded');
    const events = validateStoredEvents(handle.header, stored);
    assertContiguous(handle.id, events, from);
    return events;
  }

  async readCheckpoint(
    handle: SqlSessionHandle
  ): Promise<{ seq: number; data: Uint8Array } | null> {
    const row = (
      await this.engine.query(
        `SELECT checkpoint_seq, checkpoint_data, checkpoint_digest FROM agent_session_logs
          WHERE runtime_session_id = ? AND checkpoint_data IS NOT NULL
            AND checkpoint_seq <= event_count`,
        [String(handle.id)]
      )
    ).rows[0];
    const data = row?.['checkpoint_data'];
    if (!(data instanceof Uint8Array) || sha256BytesHex(data) !== row?.['checkpoint_digest'])
      return null;
    return { seq: Number(row['checkpoint_seq']), data };
  }

  /** A compare-and-swap that only moves the checkpoint forward and never past the stored log. */
  async writeCheckpoint(
    handle: SqlSessionHandle,
    { seq, data }: { seq: number; data: Uint8Array }
  ): Promise<void> {
    if (this.exclusive) {
      if (!Number.isSafeInteger(seq) || seq < 0) throw Error('checkpoint_cursor_invalid');
    } else if (!Number.isSafeInteger(seq) || seq < 0 || data.byteLength > BYTE_LIMIT)
      throw new Error('session_checkpoint_budget_exceeded');
    const key = String(handle.id);
    const now = this.exclusive ? undefined : await this.engine.now();
    const { rows } = await this.engine.query(
      `UPDATE agent_session_logs
          SET checkpoint_seq = ?, checkpoint_data = ?, checkpoint_digest = ?
        WHERE runtime_session_id = ? AND writer_fence = ? AND event_count >= ?
          AND (checkpoint_seq IS NULL OR checkpoint_seq <= ?)${
            now === undefined
              ? ''
              : ` AND ((run_id = '' AND lease_expires_at > ?) OR EXISTS (
                    SELECT 1 FROM agent_session_mappings m
                     WHERE m.run_id = agent_session_logs.run_id
                       AND m.runtime_session_id = agent_session_logs.runtime_session_id
                       AND m.writer_fence = ? AND m.released_at IS NULL AND m.lease_expires_at > ?))`
          }
        RETURNING runtime_session_id`,
      [
        seq,
        data,
        sha256BytesHex(data),
        key,
        handle.writerFence(),
        seq,
        seq,
        ...(now === undefined ? [] : [now, handle.writerFence(), now])
      ]
    );
    if (rows.length !== 1) throw new SessionOwnershipLostError(handle.id);
  }

  /** The earliest log position an unfinished input of the log's run still needs. */
  async recoveryFloor(handle: SqlSessionHandle): Promise<number | undefined> {
    const row = (
      await this.engine.query(
        `SELECT l.run_id, MIN(i.session_event_seq) AS floor FROM agent_session_logs l
           LEFT JOIN agent_run_inputs i ON i.run_id = l.run_id
            AND (i.processed_at IS NULL OR i.processed_event_seq IS NULL)
          WHERE l.runtime_session_id = ? GROUP BY l.run_id`,
        [String(handle.id)]
      )
    ).rows[0];
    if (!row) return undefined;
    return row['floor'] === null ? handle.storedCount : Number(row['floor']);
  }

  /** Releases write ownership; a write handle whose log never materialized leaves no row. */
  async release(handle: SqlSessionHandle): Promise<void> {
    const key = String(handle.id);
    if (this.exclusive) {
      if (handle.access === 'write') {
        await this.drain?.(handle.id);
        await this.engine.transaction([
          {
            sql: 'DELETE FROM agent_session_logs WHERE runtime_session_id = ? AND writer_fence = ? AND materialized = ?',
            params: [key, handle.writerFence(), 0]
          },
          {
            sql: 'UPDATE agent_session_logs SET writer_fence = NULL WHERE runtime_session_id = ? AND writer_fence = ?',
            params: [key, handle.writerFence()]
          }
        ]);
      }
      this.forget(handle);
      return;
    }
    this.forget(handle);
    if (handle.access !== 'write' || handle.materialized || handle.storedCount !== 0) return;
    // A failed delete is harmless: the next create adopts an empty log.
    await this.engine
      .query(
        'DELETE FROM agent_session_logs WHERE runtime_session_id = ? AND event_count = 0 AND writer_fence = ?',
        [key, handle.writerFence()]
      )
      .catch(() => undefined);
  }

  private track(handle: SqlSessionHandle): SqlSessionHandle {
    if (this.exclusive) this.handles.add(handle);
    if (handle.access === 'write') this.writeHandles.set(String(handle.id), handle);
    return handle;
  }

  private forget(handle: SqlSessionHandle): void {
    handle.closed = true;
    this.handles.delete(handle);
    const key = String(handle.id);
    if (this.writeHandles.get(key) === handle) this.writeHandles.delete(key);
  }

  private async readRow(key: string): Promise<LogRow | undefined> {
    const row = (
      await this.engine.query(
        `SELECT ${LOG_COLUMNS} FROM agent_session_logs WHERE runtime_session_id = ?`,
        [key]
      )
    ).rows[0];
    return row && logRow(row);
  }

  /** Takes the log row before reading it: a writer of the row waits for this transaction. */
  private async holdLog(tx: StorageTransaction, key: string): Promise<LogRow | undefined> {
    const held = await tx.query(
      'UPDATE agent_session_logs SET event_count = event_count WHERE runtime_session_id = ?',
      [key]
    );
    if (held.changes !== 1) return undefined;
    const row = (
      await tx.query(`SELECT ${LOG_COLUMNS} FROM agent_session_logs WHERE runtime_session_id = ?`, [
        key
      ])
    ).rows[0];
    return row && logRow(row);
  }

  private async mappingOf(
    tx: StorageTransaction,
    key: string,
    runId?: string
  ): Promise<MappingFacts | undefined> {
    const row = (
      await tx.query(
        `SELECT tenant_id, run_id, publication_id, writer_fence, released_at, lease_expires_at
           FROM agent_session_mappings
          WHERE runtime_session_id = ?${runId === undefined ? '' : ' AND run_id = ?'}`,
        runId === undefined ? [key] : [key, runId]
      )
    ).rows[0];
    return (
      row && {
        tenantId: String(row['tenant_id']),
        runId: String(row['run_id']),
        publicationId: String(row['publication_id']),
        writerFence: String(row['writer_fence']),
        releasedAt: text(row['released_at']),
        leaseExpiresAt: text(row['lease_expires_at'])
      }
    );
  }

  private mappingLive(mapping: MappingFacts, now: string): boolean {
    return mapping.releasedAt === null && after(mapping.leaseExpiresAt, now);
  }

  /** A stored log never serves a mapping of another publication or tenant. */
  private assertMappingServesLog(id: SessionId, row: LogRow, mapping: MappingFacts): void {
    if (row.publicationId !== '' && row.publicationId !== mapping.publicationId)
      throw new Error(
        `session ${String(id)} is stored under publication ${row.publicationId}; refusing to serve mapping publication ${mapping.publicationId} (cross-publication recovery refused)`
      );
    if (row.tenantId !== '' && row.tenantId !== mapping.tenantId)
      throw new Error(
        `session ${String(id)} is stored under tenant ${row.tenantId}; refusing to serve mapping tenant ${mapping.tenantId} (cross-tenant recovery refused)`
      );
  }

  private snapshotOf(row: Record<string, EngineValue>): SessionPersistenceSnapshot {
    const eventCount = Number(row['event_count']);
    return {
      header: JSON.parse(String(row['header'])) as SessionHeader,
      revision: SessionPersistenceRevision(
        this.exclusive ? String(eventCount) : `pg:${Number(row['revision'])}:${eventCount}`
      ),
      eventCount
    };
  }
}

function insertEvents(key: string, events: readonly SessionEvent[]): EngineStatement[] {
  const statements: EngineStatement[] = [];
  for (let start = 0; start < events.length; start += 256) {
    const chunk = events.slice(start, start + 256);
    statements.push({
      sql: `INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES ${chunk
        .map(() => '(?, ?, ?)')
        .join(', ')}`,
      params: chunk.flatMap((event) => [key, Number(event.seq), encodeSessionEvent(event)])
    });
  }
  return statements;
}

const exclusiveOwners = new WeakMap<SqliteDriverPort, SessionPersistenceOptions>();

/** The options of the process that owns a SQLite file alone: one engine per file. */
export function exclusiveFileSessionPersistence(
  driver: SqliteDriverPort
): SessionPersistenceOptions {
  let options = exclusiveOwners.get(driver);
  if (!options) {
    options = {
      engine: sqliteEngine(driver),
      ownership: 'exclusive-file',
      prepare: () => migrateSessionLogs(driver),
      beforeClose: (drain) => driver.beforeClose(drain)
    };
    exclusiveOwners.set(driver, options);
  }
  return options;
}

/**
 * Mounts the backend as `ctx.sessionPersistence` and bridges live events:
 * the agent loop persists only the pre-publication suffix through its write
 * handle, while `session/event` carries the live events of the sessions this
 * backend holds a write handle for. A session disposed without a flush loses
 * its buffer; a write-behind that never materialized never existed.
 */
export function createSessionPersistencePlugin(options: SessionPersistenceOptions): Plugin {
  return {
    name: 'keeco-session-persistence',
    async apply(ctx: Context) {
      const backend = new SqlSessionPersistence(ctx, options);
      await backend.initialize();
      if (options.ownership === 'exclusive-file') bufferUntilHandleFlush(ctx, backend);
      else commitOnSessionFlush(ctx, backend);
    }
  };
}

/** Live events wait for their write handle's flush or close, which commits them first. */
function bufferUntilHandleFlush(ctx: Context, backend: SqlSessionPersistence): void {
  const pending = new Map<SessionId, SessionEvent[]>();
  backend.drain = (id) =>
    backend.engine.coordinate('runtime-buffer:' + id, async () => {
      const batch = pending.get(id);
      const handle = backend.activeWriteHandle(id);
      if (!batch?.length || !handle) return;
      await handle.append([...batch]);
      const remaining = (pending.get(id) ?? []).slice(batch.length);
      if (remaining.length) pending.set(id, remaining);
      else pending.delete(id);
    });
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (!backend.activeWriteHandle(session.id)) return;
    pending.set(session.id, [...(pending.get(session.id) ?? []), event]);
  });
  ctx.on('session/flush', async (session: Session) => {
    await backend.activeWriteHandle(session.id)?.flush();
  });
}

/**
 * `session/flush` commits the buffered suffix through the write handle, one
 * flush per session at a time; the commit re-verifies the owner, so a stale
 * process after takeover fails its flush. Closed turns and every 512 newly
 * stored events also store a bounded checkpoint.
 */
function commitOnSessionFlush(ctx: Context, backend: SqlSessionPersistence): void {
  const buffered = new WeakMap<object, SessionEvent[]>();
  const checkpointed = new WeakMap<object, number>();
  const flushing = new WeakMap<object, Promise<void>>();
  ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
    const handle = backend.activeWriteHandle(String(session.id));
    if (!handle) return;
    if (Number(event.seq) < handle.observedStoredCount()) return;
    const pending = buffered.get(session) ?? [];
    pending.push(event);
    buffered.set(session, pending);
  });
  const flushSession = async (session: Session) => {
    const handle = backend.activeWriteHandle(String(session.id));
    const pending = buffered.get(session);
    if (!handle || !pending || pending.length === 0) return;
    const next = handle.observedStoredCount();
    const batch = pending
      .filter((event) => Number(event.seq) >= next)
      .sort((a, b) => Number(a.seq) - Number(b.seq));
    if (batch.length === 0) return;
    await handle.append(batch);
    handle.markMaterialized();
    buffered.set(
      session,
      pending.filter((event) => Number(event.seq) >= handle.observedStoredCount())
    );
    // A cache failure never invalidates committed canonical events.
    const cut = Number(session.seq);
    if (cut <= handle.observedStoredCount() && cut - (checkpointed.get(session) ?? 0) >= 512) {
      try {
        const registry = ctx.get('sessionProjections');
        const floor = await handle.recoveryFloor?.();
        const currentCut = Number(session.seq);
        if (currentCut > handle.observedStoredCount()) return;
        const data = session.checkpoint(registry?.checkpoint(session), floor);
        await handle.writeCheckpoint({ seq: currentCut, data });
        session.setArchiveReader(
          async (offset, limit) => (await handle.read(offset, limit)).events
        );
        session.releaseCheckpointHistory(data);
        checkpointed.set(session, currentCut);
      } catch {
        checkpointed.set(session, cut);
        console.warn('session_checkpoint_unavailable');
      }
    }
  };
  ctx.on('session/flush', async (session: Session) => {
    const pending = (flushing.get(session) ?? Promise.resolve())
      .catch(() => {})
      .then(() => flushSession(session));
    flushing.set(session, pending);
    try {
      await pending;
    } finally {
      if (flushing.get(session) === pending) flushing.delete(session);
    }
  });
}
