import type { UsageStore } from './port.js';
import type { UsageEventInput, UsageRange, UsageEventRecord, UsageTotals } from './types.js';

/**
 * Durable outbox for usage metering. When the ledger write
 * fails transiently, the event is queued here and replayed with capped
 * exponential backoff. Replay is safe because the ledger dedups on
 * (tenantId, requestId): a queued event that was in fact recorded is a
 * no-op on flush. The outbox is the acceptance boundary — once enqueue
 * commits, billing survives process restarts.
 */

/** Queued event with delivery bookkeeping. */
export interface UsageOutboxEntry<Event = UsageEventInput> {
  readonly id: string;
  readonly event: Event;
  /** Optional for legacy model stores; typed non-model stores require this lease fence. */
  readonly leaseToken?: string;
  readonly attempts: number;
  /** Sanitized failure category of the last attempt (never payloads). */
  readonly lastError: string | null;
  readonly nextAttemptAt: string;
  readonly createdAt: string;
}

/**
 * Outbox persistence port. `claimDue` must be safe under concurrent
 * flushers (the PG implementation uses SELECT ... FOR UPDATE SKIP LOCKED);
 * a claimed entry is excluded from other claims until `markDelivered` or
 * `markFailed` settles it.
 */
export interface UsageOutboxStore<Event = UsageEventInput> {
  enqueue(event: Event, now: string): Promise<void>;
  /** Atomically claim up to `limit` due entries (nextAttemptAt <= now). */
  claimDue(limit: number, now: string, leaseMs: number): Promise<UsageOutboxEntry<Event>[]>;
  markDelivered(id: string, leaseToken?: string): Promise<void>;
  /** Requeue with one more attempt and the next backoff deadline. */
  markFailed(
    id: string,
    attempts: number,
    error: string,
    nextAttemptAt: string,
    leaseToken?: string
  ): Promise<void>;
  pendingCount(): Promise<number>;
}

/** Serializes bigint costs so jsonb/JSON never see a bigint or float. */
export function serializeOutboxEvent(event: UsageEventInput): Record<string, unknown> {
  return {
    ...event,
    costMicros:
      event.costMicros === null || event.costMicros === undefined
        ? null
        : event.costMicros.toString()
  };
}

export function deserializeOutboxEvent(raw: unknown): UsageEventInput {
  const value = raw as UsageEventInput & { costMicros?: string | bigint | null };
  return {
    ...value,
    costMicros:
      value.costMicros === null || value.costMicros === undefined ? null : BigInt(value.costMicros)
  };
}

export interface UsageOutboxFlusherOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly batchSize?: number;
  readonly onError?: ((message: string) => void) | undefined;
}

function sanitizeError(error: unknown): string {
  // Categories only: no store payloads, connection strings or event bodies.
  return error instanceof Error ? 'record_failed' : 'unknown_error';
}

/**
 * Write-through resilient ledger: try the primary store; on failure enqueue
 * into the outbox and report 'recorded' — the event is durably accepted and
 * will be delivered exactly once. Only an outbox enqueue failure propagates
 * (nothing is durable then), which the metering wrapper reports via onError.
 */
export class ResilientUsageStore implements UsageStore {
  constructor(
    private readonly primary: UsageStore,
    private readonly outbox: UsageOutboxStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async record(input: UsageEventInput): Promise<{ outcome: 'recorded' | 'duplicate' }> {
    try {
      return await this.primary.record(input);
    } catch (error) {
      await this.outbox.enqueue(input, this.now().toISOString());
      void error; // the durable queue is the report; flush errors surface there
      return { outcome: 'recorded' };
    }
  }

  list(tenantId: string, range?: UsageRange): Promise<UsageEventRecord[]> {
    return this.primary.list(tenantId, range);
  }

  totals(tenantId: string, range?: UsageRange): Promise<UsageTotals> {
    return this.primary.totals(tenantId, range);
  }
}

/**
 * Replays queued events into the ledger with capped exponential backoff.
 * `flushOnce` is the unit of work (also directly testable); `start`/`stop`
 * run it on an interval with an unref'd timer, never overlapping runs.
 */
export class UsageOutboxFlusher<Event = UsageEventInput> {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly batchSize: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<number> | null = null;
  private closed = false;

  constructor(
    private readonly outbox: UsageOutboxStore<Event>,
    private readonly ledger: { record(event: Event): Promise<unknown> },
    options: UsageOutboxFlusherOptions = {},
    private readonly now: () => Date = () => new Date()
  ) {
    this.maxAttempts = options.maxAttempts ?? 20;
    this.baseDelayMs = options.baseDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 60_000;
    this.batchSize = options.batchSize ?? 100;
    this.onError = options.onError;
    if (
      !Number.isInteger(this.maxAttempts) ||
      this.maxAttempts < 1 ||
      this.maxAttempts > 1000 ||
      !Number.isInteger(this.baseDelayMs) ||
      this.baseDelayMs < 1 ||
      !Number.isInteger(this.maxDelayMs) ||
      this.maxDelayMs < this.baseDelayMs ||
      this.maxDelayMs > 1800000 ||
      !Number.isInteger(this.batchSize) ||
      this.batchSize < 1 ||
      this.batchSize > 1000
    )
      throw new Error('invalid usage outbox bounds');
  }

  private readonly onError: ((message: string) => void) | undefined;

  /** One replay pass. Returns the number of entries delivered. */
  flushOnce(): Promise<number> {
    if (this.closed) return Promise.reject(new Error('usage outbox closed'));
    if (this.inFlight) return this.inFlight;
    const task = this.flushBatch().finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async flushBatch(): Promise<number> {
    const claimed = await this.outbox.claimDue(
      this.batchSize,
      this.now().toISOString(),
      this.maxDelayMs * 2
    );
    let delivered = 0;
    for (const entry of claimed) {
      try {
        await this.ledger.record(entry.event);
        await this.outbox.markDelivered(entry.id, entry.leaseToken);
        delivered += 1;
      } catch (error) {
        const attempts = entry.attempts + 1;
        if (attempts >= this.maxAttempts) {
          // Dead-letter: keep the row but park it far in the future; the
          // pending count stays honest and an operator can inspect it.
          this.onError?.(
            `usage outbox entry ${entry.id} parked after ${attempts} attempts (${sanitizeError(error)})`
          );
        }
        const delay = Math.min(this.baseDelayMs * 2 ** Math.min(attempts, 10), this.maxDelayMs);
        const next =
          attempts >= this.maxAttempts
            ? new Date(this.now().getTime() + 30 * 86_400_000).toISOString()
            : new Date(this.now().getTime() + delay).toISOString();
        try {
          await this.outbox.markFailed(
            entry.id,
            attempts,
            sanitizeError(error),
            next,
            entry.leaseToken
          );
        } catch {
          this.onError?.(`usage outbox failed to record retry for ${entry.id}`);
        }
      }
    }
    return delivered;
  }

  start(intervalMs = 5_000): void {
    if (this.closed) throw new Error('usage outbox closed');
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 3600000)
      throw new Error('invalid usage outbox interval');
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.flushOnce()
        .catch(() => this.onError?.('usage outbox flush pass failed'))
        .finally(() => {
          this.running = false;
        });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Wait for an actual in-flight flush before the owner releases the borrowed pool. */
  async close(): Promise<void> {
    this.closed = true;
    this.stop();
    await this.inFlight?.catch(() => {});
  }
}
