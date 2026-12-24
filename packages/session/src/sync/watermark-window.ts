/**
 * EC-05b S16 lagging watermark window (A01 ruling (a), interfaces.md §9.11).
 *
 * The incremental stream is ordered by an `updated_at` timestamp stamped while
 * a transaction is still OPEN. A transaction that stamps T and commits at C > T
 * is invisible to a reader at R with T < C, yet a position-based stream that
 * advanced past T would never see it again — a permanent gap. The fix is not a
 * bigger watermark, it is a LAGGING one:
 *
 *   - a read only serves rows with `updated_at <= through`, where
 *     `through = dbNow - maxTransactionDurationMs`;
 *   - the cursor watermark may advance to `through` only when the page is
 *     exhausted (a truncated page stops at its last row);
 *   - the snapshot cut is frozen at `min(MAX(updated_at), through)`;
 *   - the page's reported high-water is `max(cursorWatermark, through)`, so the
 *     engine's monotonicity check never mistakes a horizon-only advance for a
 *     data regression, and `SyncEngine` can require every minted cursor to stay
 *     at or below the high-water it reports.
 *
 * THEOREM (horizon assumption). If every committed row satisfies
 * `commit - updated_at <= D`, then no row can become visible behind an already
 * advanced cursor position:
 *
 *   Let R be a read at time r (through = r - D) that saw every readable row
 *   with `updated_at <= through`. Let X be a row invisible at r, committing at
 *   c > r. By the assumption `stamp(X) >= c - D > r - D = through`, hence
 *   `stamp(X) > through >= every time this stream has advanced past`, so the
 *   next pull (bounded by a later `through`) still finds it after its position.
 *   The same argument covers the snapshot: its cut is `<= through`, so any row
 *   invisible to the snapshot is above the baseline position.
 *
 * CONSEQUENCE. The guarantee is exactly as strong as the horizon assumption.
 * It is NOT "close enough": a transaction exceeding D can still be lost, so
 * `through` must be derived from a provable bound, never a heuristic:
 *
 *   - PostgreSQL 17+: `transaction_timeout` aborts any transaction older than
 *     the setting, so `commit - transaction_start <= transaction_timeout`, and
 *     every write stamps at or after the transaction start (`now()` is the
 *     transaction start; `clock_timestamp()` is later). Configure
 *     `transaction_timeout <= maxTransactionDurationMs` and verify it at boot
 *     with `assertPgTransactionBound`. PostgreSQL 16 and older have no such
 *     setting; there the horizon is unprovable and the caller must say so
 *     instead of asserting S16 as passed.
 *   - The single-owner SQLite host executes every transaction synchronously in
 *     one process (`SqliteDatabase.transaction`), so no writer can be
 *     mid-transaction while this reader runs: `D = 0` is valid THERE and only
 *     there. It requires the frozen single-writer rule; a second process able
 *     to write the same file invalidates it.
 *   - The clock MUST be the authority's clock. `pgDatabaseClock` reads
 *     `clock_timestamp()`; `sqliteDatabaseClock` reads SQLite's own clock.
 *     The `Date.now()` fallback is only exact for a host whose rows are stamped
 *     with that same clock (tests, the desktop single owner). A cloud host
 *     that forgets to inject the database clock is not proven safe.
 *
 * An unreadable clock fails the pull with `sync_gap` instead of guessing.
 *
 * Dialect hand-off: `timeParam` encodes an epoch-ms instant for the SQL
 * dialect's timestamp column (PG binds an ISO-8601 string for `timestamptz`,
 * SQLite binds the integer it stores). Domains stay dialect-free.
 */

import { SyncError } from './types.js';

/** Default horizon: one minute of write-to-commit slack. */
export const SYNC_MAX_TRANSACTION_DURATION_MS = 60_000;

export type SyncClockQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<readonly Record<string, unknown>[]>;

/** Database clock in epoch milliseconds. Must come from the authority itself. */
export type SyncClock = () => Promise<number>;

/** Encodes an epoch-ms instant for the dialect's timestamp column. */
export type SyncTimeParam = (epochMs: number) => string | number;

export interface SyncHorizonOptions {
  /**
   * Database clock (see `pgDatabaseClock` / `sqliteDatabaseClock`). Defaults to
   * the host clock, which is exact only where rows are stamped with it.
   */
  readonly clock?: SyncClock;
  /** Bound on `commit - updated_at`. Defaults to one minute. */
  readonly maxTransactionDurationMs?: number;
  /** Dialect timestamp encoding; defaults to the raw epoch-ms number. */
  readonly timeParam?: SyncTimeParam;
}

export function laggingBoundary(nowMs: number, maxTransactionDurationMs: number): number {
  // Clamp at the epoch floor: a horizon wider than the readable clock must
  // still yield a valid instant to bind, never a negative timestamp ("the
  // future" of no rows).
  return Math.max(0, nowMs - Math.max(0, maxTransactionDurationMs));
}

/** Resolved horizon carried by one domain adapter. */
export class SyncWatermarkWindow {
  readonly maxTransactionDurationMs: number;
  private readonly clock: SyncClock;
  private readonly encode: SyncTimeParam;

  constructor(options: SyncHorizonOptions = {}) {
    const duration = options.maxTransactionDurationMs ?? SYNC_MAX_TRANSACTION_DURATION_MS;
    if (!Number.isFinite(duration) || duration < 0)
      throw new SyncError(
        'sync_scope_mismatch',
        400,
        'maxTransactionDurationMs must be a non-negative finite number'
      );
    this.maxTransactionDurationMs = duration;
    this.clock = options.clock ?? (() => Promise.resolve(Date.now()));
    this.encode = options.timeParam ?? ((epochMs) => epochMs);
  }

  /** True when the window actually lags (D > 0). */
  get lagging(): boolean {
    return this.maxTransactionDurationMs > 0;
  }

  /**
   * The newest instant this reader may serve: `dbNow - D`. Reading the clock
   * BEFORE the page query keeps the bound on the conservative side.
   */
  async through(): Promise<number> {
    let now: number;
    try {
      now = await this.clock();
    } catch (error) {
      throw clockUnreadable(error);
    }
    if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) throw clockUnreadable(now);
    return laggingBoundary(now, this.maxTransactionDurationMs);
  }

  /** Encodes an instant for the injected SQL dialect. */
  bind(epochMs: number): string | number {
    return this.encode(epochMs);
  }
}

const clockUnreadable = (detail: unknown): SyncError =>
  new SyncError(
    'sync_gap',
    502,
    `Database clock is unreadable (${String(
      detail instanceof Error ? detail.message : detail
    )}); refusing to guess a sync horizon`
  );

/** PostgreSQL clock: the database's own transaction-independent instant. */
export function pgDatabaseClock(query: SyncClockQueryFn): SyncClock {
  return async () => {
    const rows = await query('SELECT clock_timestamp() AS now', []);
    const value = rows[0]?.['now'];
    const ms =
      value instanceof Date
        ? value.getTime()
        : typeof value === 'number'
          ? value
          : typeof value === 'string'
            ? Date.parse(value)
            : Number.NaN;
    if (!Number.isFinite(ms)) throw clockUnreadable(value === undefined ? 'no row' : value);
    return ms;
  };
}

/** SQLite clock (portable julianday arithmetic; no `subsec` modifier needed). */
export function sqliteDatabaseClock(query: SyncClockQueryFn): SyncClock {
  return async () => {
    const rows = await query(
      `SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now`,
      []
    );
    const value = rows[0]?.['now'];
    const ms = Number(value);
    if (!Number.isFinite(ms)) throw clockUnreadable(value === undefined ? 'no row' : value);
    return ms;
  };
}

/** `timestamptz` binding for PG: an ISO-8601 instant, never a bare number. */
export const pgTimeParam: SyncTimeParam = (epochMs) => new Date(epochMs).toISOString();

/** SQLite stores epoch milliseconds as INTEGER. */
export const sqliteTimeParam: SyncTimeParam = (epochMs) => epochMs;

// ---- horizon enforcement (PG 17) ------------------------------------------------

export interface PgTransactionBoundFacts {
  /** `server_version_num` (e.g. 170000), null when unreadable. */
  readonly serverVersionNum: number | null;
  /** Parsed `transaction_timeout`; null when disabled (0) or absent. */
  readonly transactionTimeoutMs: number | null;
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

export class SyncHorizonUnprovenError extends Error {
  constructor(readonly facts: PgTransactionBoundFacts) {
    super(`S16 horizon is not enforced: ${facts.reasons.join('; ')}`);
    this.name = 'SyncHorizonUnprovenError';
  }
}

/**
 * Parses a PG interval setting as returned by `SHOW`/`current_setting`
 * ("0", "30s", "1min", "250ms", "1h 30min"). Returns null for disabled ("0"),
 * NaN for an unreadable value.
 */
export function parsePgIntervalMs(value: unknown): number | null {
  if (typeof value === 'number') return value === 0 ? null : value;
  if (typeof value !== 'string') return Number.NaN;
  const text = value.trim();
  if (text === '') return Number.NaN;
  if (text === '0') return null;
  const units: Record<string, number> = {
    us: 0.001,
    ms: 1,
    s: 1_000,
    min: 60_000,
    h: 3_600_000,
    d: 86_400_000
  };
  const pattern = /(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)\b/g;
  let total = 0;
  let matched = false;
  for (const match of text.matchAll(pattern)) {
    matched = true;
    total += Number(match[1]) * units[match[2]!]!;
  }
  if (!matched) return Number.NaN;
  // Anything not covered by the unit pattern is unreadable, not "assume 0".
  const remainder = text.replace(pattern, '').replace(/[\s,]/g, '');
  if (remainder.length > 0) return Number.NaN;
  return total;
}

/**
 * Reads the facts that decide whether PG actually enforces the horizon:
 * PostgreSQL 17 or newer AND a finite `transaction_timeout` not exceeding the
 * declared maximum. Without both, S16 cannot be claimed as proven.
 */
export async function inspectPgTransactionBound(
  query: SyncClockQueryFn,
  maxTransactionDurationMs: number
): Promise<PgTransactionBoundFacts> {
  const rows = await query(
    `SELECT current_setting('server_version_num') AS version,
            current_setting('transaction_timeout', true) AS timeout`,
    []
  );
  const row = rows[0];
  const version = Number(row?.['version']);
  const serverVersionNum = Number.isFinite(version) ? version : null;
  const timeoutMs = parsePgIntervalMs(row?.['timeout']);
  const reasons: string[] = [];
  if (serverVersionNum === null) reasons.push('server_version_num is unreadable');
  else if (serverVersionNum < 170000)
    reasons.push(`PostgreSQL 17 or newer is required (server ${serverVersionNum})`);
  if (timeoutMs === null) reasons.push('transaction_timeout is disabled (0)');
  else if (!Number.isFinite(timeoutMs)) reasons.push('transaction_timeout is unreadable');
  else if (timeoutMs <= 0) reasons.push('transaction_timeout must be positive');
  else if (timeoutMs > maxTransactionDurationMs)
    reasons.push(
      `transaction_timeout (${timeoutMs}ms) exceeds the declared horizon (${maxTransactionDurationMs}ms)`
    );
  return {
    serverVersionNum,
    transactionTimeoutMs: timeoutMs !== null && Number.isFinite(timeoutMs) ? timeoutMs : null,
    ok: reasons.length === 0,
    reasons
  };
}

/** Boot-time assertion; composition calls it before mounting the cloud sync. */
export async function assertPgTransactionBound(
  query: SyncClockQueryFn,
  maxTransactionDurationMs: number
): Promise<PgTransactionBoundFacts> {
  const facts = await inspectPgTransactionBound(query, maxTransactionDurationMs);
  if (!facts.ok) throw new SyncHorizonUnprovenError(facts);
  return facts;
}
