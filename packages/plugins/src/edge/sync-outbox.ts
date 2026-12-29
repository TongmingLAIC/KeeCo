/**
 * Sync outbox (edge-cloud C batch client half, protocol §5.1 write side) —
 * the offline write queue a thin client keeps against the /api/v1 sync
 * transport's intent surface.
 *
 * The wire contract is the frozen §9.2 intent surface:
 * - `POST /sync/intents` enqueues a write intent keyed by `requestKey`; a
 *   redelivery of the same key answers `replayed`, so a flush interrupted
 *   mid-flight resumes WITHOUT duplicates. `conflict` is a durable answer
 *   (strategy resolution is a separate, host-owned concern).
 * - `POST /sync/intents/reconnect` answers what the server already holds for
 *   a key: `settled` (done — the entry leaves the outbox), `open` (in
 *   flight), `stale`/`missing` (host decides to re-enqueue via flush).
 *
 * Order discipline: a flush walks pending entries in append order and STOPS
 * at the first failure — later writes never jump ahead of an undelivered
 * earlier one. The outbox owns no storage: persistence is an injected
 * `SyncOutboxStore` (durable on the host, `InMemorySyncOutboxStore` for
 * harnesses), and the host authors entries including `requestKey`.
 */
import {
  SYNC_TRANSPORT_PROTOCOL_VERSION,
  syncEnqueueIntentResponseSchema,
  syncReconnectResponseSchema,
  type SyncPendingIntentDto,
  type SyncReconnectResponseDto
} from '@keeco/contracts';

import type { SyncReplicaScope, SyncReplicaTransport } from './sync-replica.js';

/** One queued write; authored (and keyed) entirely by the host. */
export interface SyncOutboxEntry {
  readonly requestKey: string;
  readonly resourceId: string;
  readonly operation: 'upsert' | 'delete';
  readonly payload: unknown;
  readonly createdAt: string;
}

/** Host-owned persistence for the outbox (durable offline queue). */
export interface SyncOutboxStore {
  /** Idempotent by requestKey; rejects an empty key. */
  add(entry: SyncOutboxEntry): Promise<void>;
  /** Pending entries in stable APPEND order (the flush order). */
  listPending(): Promise<SyncOutboxEntry[]>;
  /** The server durably answered for this key; the entry leaves the queue. */
  markDelivered(requestKey: string, outcome: 'queued' | 'replayed' | 'conflict'): Promise<void>;
  /** Unconditionally drops an entry (host-initiated cancel). */
  remove(requestKey: string): Promise<void>;
}

export interface SyncOutboxOptions {
  readonly transport: SyncReplicaTransport;
  readonly scope: SyncReplicaScope;
  readonly store: SyncOutboxStore;
}

export interface SyncOutboxFlushReport {
  /** Entries this flush attempted before stopping. */
  readonly attempted: number;
  /** Server-acknowledged writes (`queued` first delivery, `replayed` redelivery). */
  readonly delivered: number;
  /** Durable conflict answers — surfaced to the host, never retried here. */
  readonly conflicts: ReadonlyArray<{ requestKey: string; resourceId: string }>;
  /** Entries still pending after this flush (first failure stopped the walk). */
  readonly remaining: number;
  readonly failure?: { requestKey: string; code: string };
}

export interface SyncOutboxRecovery {
  readonly decision: SyncReconnectResponseDto['decision'];
  readonly intent: SyncPendingIntentDto | null;
}

export class SyncOutboxError extends Error {
  constructor(
    readonly code: 'invalid_entry' | 'invalid_response',
    message: string,
    /** Server error code when the transport surfaced an error envelope. */
    readonly serverCode?: string
  ) {
    super(message);
  }
}

export class SyncOutbox {
  constructor(private readonly options: SyncOutboxOptions) {}

  /** Queues one write; idempotent by requestKey, order preserved by the store. */
  async append(entry: SyncOutboxEntry): Promise<void> {
    if (entry.requestKey.length === 0)
      throw new SyncOutboxError('invalid_entry', 'requestKey 不能为空。');
    await this.options.store.add(entry);
  }

  /** Host-initiated drop of a pending entry. */
  async cancel(requestKey: string): Promise<void> {
    await this.options.store.remove(requestKey);
  }

  /**
   * Delivers pending entries in append order, stopping at the first failure.
   * Interrupted flushes resume safely: the same requestKey answers `replayed`.
   */
  async flush(): Promise<SyncOutboxFlushReport> {
    const pending = await this.options.store.listPending();
    let failure: { requestKey: string; code: string } | undefined;
    let attempted = 0;
    let delivered = 0;
    const conflicts: Array<{ requestKey: string; resourceId: string }> = [];
    for (const entry of pending) {
      attempted += 1;
      let response: unknown;
      try {
        response = await this.options.transport.post('/api/v1/sync/intents', {
          // §9.2 H09 envelope: the client declares its protocol version on
          // every request so a mixed-version server answers precisely.
          protocolVersion: SYNC_TRANSPORT_PROTOCOL_VERSION,
          scope: this.options.scope,
          requestKey: entry.requestKey,
          resourceId: entry.resourceId,
          operation: entry.operation,
          payload: entry.payload
        });
      } catch (error) {
        failure = {
          requestKey: entry.requestKey,
          code: error instanceof SyncOutboxError ? error.code : 'transport_unavailable'
        };
        // Transport down mid-walk: order discipline stops the flush here.
        break;
      }
      const envelope = response as { error?: { code?: unknown } } | null;
      if (
        envelope !== null &&
        typeof envelope === 'object' &&
        'error' in envelope &&
        typeof envelope.error === 'object'
      ) {
        failure = {
          requestKey: entry.requestKey,
          code: typeof envelope.error?.code === 'string' ? envelope.error.code : 'server_refused'
        };
        // A server refusal (scope mismatch, authorization stale, ...) is not
        // retryable by re-sending the same body — stop and keep the order.
        break;
      }
      const parsed = syncEnqueueIntentResponseSchema.safeParse(response);
      if (!parsed.success)
        throw new SyncOutboxError('invalid_response', '意图入队未通过校验。');
      if (parsed.data.outcome === 'conflict') {
        conflicts.push({ requestKey: entry.requestKey, resourceId: entry.resourceId });
        await this.options.store.markDelivered(entry.requestKey, 'conflict');
        continue;
      }
      await this.options.store.markDelivered(entry.requestKey, parsed.data.outcome);
      delivered += 1;
    }
    return {
      attempted,
      ...(failure ? { failure } : {}),
      delivered,
      conflicts,
      // Everything not durably answered (delivered or conflict) is still pending.
      remaining: pending.length - delivered - conflicts.length
    };
  }

  /**
   * Asks the server what it already holds for one key. `settled` clears the
   * entry (the work is durably done); other decisions are returned verbatim
   * for the host to act on — this method never re-enqueues on its own.
   */
  async recover(requestKey: string): Promise<SyncOutboxRecovery> {
    const response = await this.options.transport.post('/api/v1/sync/intents/reconnect', {
      protocolVersion: SYNC_TRANSPORT_PROTOCOL_VERSION,
      scope: this.options.scope,
      requestKey
    });
    const parsed = syncReconnectResponseSchema.safeParse(response);
    if (!parsed.success)
      throw new SyncOutboxError('invalid_response', '重连未通过校验。');
    if (parsed.data.decision === 'settled')
      await this.options.store.markDelivered(requestKey, 'replayed');
    return { decision: parsed.data.decision, intent: parsed.data.intent };
  }
}

/** In-memory store for harnesses and hosts without durable outbox storage. */
export class InMemorySyncOutboxStore implements SyncOutboxStore {
  private readonly order: string[] = [];
  private readonly entries = new Map<string, SyncOutboxEntry>();

  async add(entry: SyncOutboxEntry): Promise<void> {
    if (entry.requestKey.length === 0)
      throw new SyncOutboxError('invalid_entry', 'requestKey 不能为空。');
    if (this.entries.has(entry.requestKey)) return; // idempotent
    this.entries.set(entry.requestKey, entry);
    this.order.push(entry.requestKey);
  }

  async listPending(): Promise<SyncOutboxEntry[]> {
    return this.order
      .map((key) => this.entries.get(key))
      .filter((entry): entry is SyncOutboxEntry => entry !== undefined);
  }

  async markDelivered(requestKey: string): Promise<void> {
    this.entries.delete(requestKey);
    const index = this.order.indexOf(requestKey);
    if (index >= 0) this.order.splice(index, 1);
  }

  async remove(requestKey: string): Promise<void> {
    this.entries.delete(requestKey);
    const index = this.order.indexOf(requestKey);
    if (index >= 0) this.order.splice(index, 1);
  }
}
