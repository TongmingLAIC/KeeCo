import { UsageOutboxFlusher, type UsageOutboxFlusherOptions } from './outbox.js';
import {
  NonModelUsageError,
  NonModelUsageMeter,
  type NonModelUsageEvent,
  type NonModelUsageOutboxStore,
  type NonModelUsageStore
} from './nonmodel.js';
import type { NonModelWriteResult } from './nonmodel.js';

export interface NonModelUsageMeteringOptions extends UsageOutboxFlusherOptions {
  /** Optional owner's admission/drain gate. Replay is never gated as a new charge. */
  admit?: (work: () => Promise<NonModelWriteResult>) => Promise<NonModelWriteResult>;
}

/** The non-model facet exposed by InMemoryUsageStore and WebUsageLedger (same authority, same pool). */
export interface NonModelUsageLedger extends NonModelUsageStore {
  nonModelOutbox(): NonModelUsageOutboxStore;
}

/**
 * One assembly unit for the application bootstrap: the meter that domain
 * adapters (WebSearch, future tools) write through, plus the replay flusher
 * that turns durable pending facts into recorded ledger rows. It borrows the
 * ledger's pool and never ends it; `close` waits for an in-flight replay so
 * the pool owner can dispose afterwards.
 */
export class NonModelUsageMetering {
  readonly meter: NonModelUsageMeter;
  readonly flusher: UsageOutboxFlusher<NonModelUsageEvent>;
  private readonly outbox: NonModelUsageOutboxStore;

  constructor(
    ledger: NonModelUsageLedger,
    options: NonModelUsageMeteringOptions = {},
    now: () => Date = () => new Date()
  ) {
    if (typeof ledger.nonModelOutbox !== 'function' || typeof ledger.recordNonModel !== 'function')
      throw new NonModelUsageError('invalid_event');
    this.outbox = ledger.nonModelOutbox();
    this.meter = new (class extends NonModelUsageMeter {
      override record(input: NonModelUsageEvent) {
        return options.admit ? options.admit(() => super.record(input)) : super.record(input);
      }
    })(ledger, this.outbox, now);
    this.flusher = new UsageOutboxFlusher<NonModelUsageEvent>(
      this.outbox,
      // The primary ledger write is the only pending → recorded transition;
      // the flusher's own receipt never fabricates persistence (see markDelivered).
      { record: (event) => ledger.recordNonModel(event) },
      options,
      now
    );
  }

  /** Pending facts awaiting replay (also the bounded admission counter). */
  pendingCount(): Promise<number> {
    return this.outbox.pendingCount();
  }

  start(intervalMs?: number): void {
    this.flusher.start(intervalMs);
  }

  /** Stops the interval and awaits an in-flight replay; the pool is not touched. */
  close(): Promise<void> {
    return this.flusher.close();
  }
}
