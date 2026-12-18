/**
 * @keeco/quota — tenant/request throttling on top of a fixed-window
 * rate primitive. The package defines the port and the in-memory
 * fallback; the multi-node backend is P08's Redis RateLimiter, which
 * satisfies `RateWindow` structurally — no adapter, no hard dependency on
 * the redis package from core quota logic.
 */

export interface RateWindowResult {
  readonly allowed: boolean;
  readonly remaining: number;
  /** Epoch ms when the current window resets. */
  readonly resetAtMs: number;
}

/** Read-only view of one window (P12/B04 tpm pre-call gate). */
export interface RateWindowStatus extends RateWindowResult {
  /** Units already consumed in the current window. */
  readonly consumed: number;
}

/**
 * Fixed-window consume port. Structurally identical to P08's
 * `RateLimiter.consume`; implementations must be atomic under concurrency
 * (the Redis backend is, via its Lua script).
 *
 * `amount`: a consume may spend more than one unit — token
 * accounting charges a whole call's `totalTokens` into the provider's TPM
 * window in one atomic step. Omitted means 1 (request counting).
 *
 * `status` is the optional read-only peek: whether the NEXT unit would be
 * admitted without spending one. Token windows need it pre-call (refuse
 * before the provider call when the window is already over); request
 * windows do not (consume is itself the check).
 */
export interface RateWindow {
  consume(
    bucket: string,
    limit: number,
    windowMs: number,
    amount?: number
  ): Promise<RateWindowResult>;
  status?(bucket: string, limit: number, windowMs: number): Promise<RateWindowStatus>;
}

/** Tenant-scoped window factory — the exact shape P08's createRateLimiter returns. */
export interface RateWindowFactory {
  readonly scheduler?: import('@keeco/storage').FairScheduler;
  readonly reservations?: import('./reservations.js').BudgetReservationStore;
  forTenant(tenantId: string): RateWindow;
}

/**
 * Process-local window for single-node development and tests. NOT correct
 * across replicas: each process counts independently, so multi-instance
 * deployments must use the Redis-backed factory. Counters expire lazily on
 * access (plus a bounded sweep) and never persist across restarts.
 */
const DEFAULT_MAX_BUCKETS = 50_000;

export class InMemoryRateWindow implements RateWindow {
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();
  private earliestResetAtMs = Number.POSITIVE_INFINITY;
  private readonly maxBuckets: number;

  constructor(
    private readonly now: () => number = () => Date.now(),
    maxBuckets = DEFAULT_MAX_BUCKETS
  ) {
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
      throw new Error('quota maxBuckets must be a positive integer');
    }
    this.maxBuckets = maxBuckets;
  }

  get size(): number {
    return this.buckets.size;
  }

  private sweepExpired(now: number): void {
    if (now < this.earliestResetAtMs) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.buckets) {
      if (entry.resetAtMs <= now) {
        this.buckets.delete(key);
      } else if (entry.resetAtMs < earliest) {
        earliest = entry.resetAtMs;
      }
    }
    this.earliestResetAtMs = earliest;
  }

  async consume(
    bucket: string,
    limit: number,
    windowMs: number,
    amount = 1
  ): Promise<RateWindowResult> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('quota limit must be a positive integer');
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new Error('quota window must be a positive ms');
    }
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new Error('quota consume amount must be a safe positive integer');
    }
    const now = this.now();
    this.sweepExpired(now);
    let entry = this.buckets.get(bucket);
    if (!entry || entry.resetAtMs <= now) {
      if (entry) {
        this.buckets.delete(bucket);
      } else if (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      entry = { count: 0, resetAtMs: now + windowMs };
      this.buckets.set(bucket, entry);
      if (entry.resetAtMs < this.earliestResetAtMs) this.earliestResetAtMs = entry.resetAtMs;
    }
    const allowed = amount <= limit - entry.count;
    entry.count = Math.min(Number.MAX_SAFE_INTEGER, entry.count + amount);
    return {
      allowed,
      remaining: Math.max(0, limit - entry.count),
      resetAtMs: entry.resetAtMs
    };
  }

  async status(bucket: string, limit: number, windowMs: number): Promise<RateWindowStatus> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('quota limit must be a positive integer');
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new Error('quota window must be a positive ms');
    }
    const now = this.now();
    this.sweepExpired(now);
    const entry = this.buckets.get(bucket);
    if (!entry || entry.resetAtMs <= now) {
      if (entry) this.buckets.delete(bucket);
      return { allowed: true, remaining: limit, resetAtMs: now + windowMs, consumed: 0 };
    }
    return {
      allowed: entry.count < limit,
      remaining: Math.max(0, limit - entry.count),
      resetAtMs: entry.resetAtMs,
      consumed: entry.count
    };
  }
}

/** In-memory factory matching `createRateLimiter(...).forTenant` shape. */
export function createInMemoryRateWindows(now: () => number = () => Date.now()): RateWindowFactory {
  const shared = new InMemoryRateWindow(now);
  const scoped = (tenantId: string, bucket: string) => `${tenantId.length}:${tenantId}:${bucket}`;
  return {
    reservations: new MemoryBudgetReservations(now),
    forTenant(tenantId: string): RateWindow {
      return {
        consume: (bucket, limit, windowMs, amount) =>
          shared.consume(scoped(tenantId, bucket), limit, windowMs, amount),
        status: (bucket, limit, windowMs) =>
          shared.status(scoped(tenantId, bucket), limit, windowMs)
      };
    }
  };
}

export interface QuotaRequest {
  readonly tenantId: string;
  /** Bucket subject inside the tenant, e.g. `model:chat` or `user:u1:rpm`. */
  readonly subject: string;
  readonly limit: number;
  readonly windowMs: number;
  /** Units this consume spends (P12/B04 token accounting); default 1. */
  readonly amount?: number;
}

export interface QuotaDecision extends RateWindowResult {
  /** ms until the caller may retry; 0 when the request was allowed. */
  readonly retryAfterMs: number;
}

export class QuotaExceededError extends Error {
  readonly code = 'quota_exceeded' as const;
  readonly httpStatus = 429;
  readonly retryAfterMs: number;
  constructor(
    readonly subject: string,
    retryAfterMs: number
  ) {
    super(`quota exceeded for ${subject}; retry in ${retryAfterMs}ms`);
    this.name = 'QuotaExceededError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Policy layer above the window primitive: composes tenant scoping with the
 * caller's subject and turns raw results into decisions. Consuming is
 * check-and-spend in one atomic step — there is no separate "peek then
 * commit" path that could leak quota under races.
 *
 * Bucket encoding: subjects are free-form (`model:chat`, `user:u1`), but
 * backends may restrict key characters (the Redis namespace forbids
 * separators/globs). The guard therefore encodes subjects as base64url —
 * deterministic, collision-free, and valid for every backend.
 */
export class QuotaGuard {
  get scheduler() {
    return this.windows.scheduler;
  }
  get reservations() {
    return this.windows.reservations;
  }
  constructor(
    private readonly windows: RateWindowFactory,
    private readonly now: () => number = () => Date.now()
  ) {}

  static bucketFor(subject: string): string {
    return `quota-${Buffer.from(subject, 'utf8').toString('base64url')}`;
  }

  async checkRequest(request: QuotaRequest): Promise<QuotaDecision> {
    const result = await this.windows
      .forTenant(request.tenantId)
      .consume(
        QuotaGuard.bucketFor(request.subject),
        request.limit,
        request.windowMs,
        request.amount ?? 1
      );
    return {
      ...result,
      retryAfterMs: result.allowed ? 0 : Math.max(0, result.resetAtMs - this.now())
    };
  }

  /** Like checkRequest, but throws QuotaExceededError when denied. */
  async enforceRequest(request: QuotaRequest): Promise<QuotaDecision> {
    const decision = await this.checkRequest(request);
    if (!decision.allowed) {
      throw new QuotaExceededError(request.subject, decision.retryAfterMs);
    }
    return decision;
  }

  /**
   * Read-only peek: whether the next unit would be admitted,
   * WITHOUT spending one — the token-window pre-call gate. Returns null when
   * the backend cannot report status; callers then decide policy (diagnose,
   * never silently treat as admitted-or-refused).
   */
  async peekRequest(request: QuotaRequest): Promise<QuotaDecision | null> {
    const amount = request.amount ?? 1;
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new Error('quota consume amount must be a safe positive integer');
    }
    const window = this.windows.forTenant(request.tenantId);
    if (typeof window.status !== 'function') return null;
    const result = await window.status(
      QuotaGuard.bucketFor(request.subject),
      request.limit,
      request.windowMs
    );
    const allowed = result.allowed && result.consumed + amount <= request.limit;
    return {
      ...result,
      allowed,
      retryAfterMs: allowed ? 0 : Math.max(0, result.resetAtMs - this.now())
    };
  }
}

export { createSqlRateWindows } from './rate-windows.js';
import { MemoryBudgetReservations } from './reservations.js';
export {
  MemoryBudgetReservations,
  SqlBudgetReservations,
  openSqliteBudgetReservations,
  resourceBudgetReservationsTable
} from './reservations.js';
export type {
  BudgetReservation,
  BudgetUsage,
  BudgetReservationStore,
  BudgetReservationMaintenance,
  PendingBudgetReservation
} from './reservations.js';
