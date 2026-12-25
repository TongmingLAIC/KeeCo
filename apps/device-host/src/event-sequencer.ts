/**
 * Device event sequencing (A05, design E/07, matrix R12).
 *
 * A wearable/IoT link delivers samples over a lossy, reordering transport:
 * the same reading may arrive twice (retransmission) and readings may arrive
 * out of order (BLE/MQTT/serial links, store-and-forward firmware, variable
 * latency). The host must hand the gateway a per-stream, strictly increasing
 * sequence — once — without letting one lost sample stall the stream forever.
 *
 * This module owns exactly that decision and nothing else:
 *
 * - dedup by device-assigned `seq` per stream kind. A seq at or below the
 *   stream watermark, or one already held, is a duplicate: counted, never
 *   delivered, never re-opened by a late arrival;
 * - reorder into a contiguous run as soon as the gap fills;
 * - bounded latency: a held event may wait at most `maxDelayMs` for its
 *   predecessors; `sweep()` then skips the hole and releases the held run in
 *   seq order, counting the missing seqs as skipped. A lost reading costs a
 *   gap, not an unbounded wait;
 * - bounded memory: no more than `maxPendingPerStream` held events; overflow
 *   forces the same skip-and-release path instead of dropping data silently;
 * - bounded acceptance: a seq further than `maxAhead` beyond the watermark is
 *   rejected instead of dragging the watermark to an attacker-chosen value.
 *
 * What this module does NOT own: the buffer, its TTL, the capability check and
 * the durable sink. `release` hands each event to `DeviceSession.pushEvent`
 * (or any other sink), which applies its own rules; a release the sink refuses
 * is counted as refused, never as delivered.
 *
 * Browser-safe: no node:* imports, no timers. The clock is injected and the
 * gateway decides when to call `sweep()`.
 */

/** Highest device sequence accepted; above this a JS number is not exact. */
export const DEVICE_EVENT_MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;
export const DEVICE_EVENT_DEFAULT_MAX_PENDING = 64;
export const DEVICE_EVENT_DEFAULT_MAX_AHEAD = 1024;

export interface DeviceEvent {
  /** Declared stream kind; each kind has its own sequence space. */
  kind: string;
  /** Device-assigned, positive, per-kind sequence number. */
  seq: number;
  /** Opaque bounded payload; the gateway owns its meaning. */
  payload: string;
}

export interface ReleasedDeviceEvent extends DeviceEvent {
  /** Epoch ms the host first saw this event. */
  arrivedAt: number;
  /** Epoch ms spent held (`0` when it was in order). */
  delayedMs: number;
}

export type DeviceEventIngressCode =
  | 'device_event_invalid_sequence'
  | 'device_event_duplicate'
  | 'device_event_sequence_jump'
  | 'device_event_sequencer_closed';

export interface DeviceEventIngress {
  accepted: boolean;
  code: DeviceEventIngressCode | null;
}

export interface DeviceEventSequencerOptions {
  /**
   * Longest time a received event may wait for a missing predecessor. Must be
   * positive; the host picks it from the link's worst observed latency.
   */
  maxDelayMs: number;
  /** Held events per stream before a forced release (default 64). */
  maxPendingPerStream?: number;
  /** Largest acceptable distance beyond the watermark (default 1024). */
  maxAhead?: number;
  /** Injected clock in epoch ms, used for the delay window. */
  now?: () => number;
  /**
   * Sink for released events, in strictly increasing seq order per stream.
   * Returning `false` means the sink refused the event; it is then counted as
   * refused, not delivered. A thrown error is treated the same way.
   */
  release(event: ReleasedDeviceEvent): boolean | void;
  log?: (event: string, detail?: string) => void;
}

export interface DeviceEventSequencerStatus {
  streams: number;
  pending: number;
  delivered: number;
  refused: number;
  duplicates: number;
  skipped: number;
  rejected: number;
  /** Epoch ms of the oldest held event, or null when nothing is held. */
  oldestPendingAt: number | null;
}

interface StreamState {
  /** Next seq the stream expects; everything below it is a duplicate. */
  nextSeq: number;
  pending: Map<number, { event: DeviceEvent; arrivedAt: number }>;
}

const MAX_KIND_LENGTH = 128;

export class DeviceEventSequencer {
  private readonly options: DeviceEventSequencerOptions;
  private readonly now: () => number;
  private readonly maxDelayMs: number;
  private readonly maxPending: number;
  private readonly maxAhead: number;
  private readonly streams = new Map<string, StreamState>();
  private delivered = 0;
  private refused = 0;
  private duplicates = 0;
  private skipped = 0;
  private rejected = 0;
  private closed = false;

  constructor(options: DeviceEventSequencerOptions) {
    if (options === null || typeof options !== 'object' || typeof options.release !== 'function') {
      throw new TypeError('DeviceEventSequencer requires a release() sink');
    }
    if (!Number.isFinite(options.maxDelayMs) || Math.floor(options.maxDelayMs) <= 0) {
      throw new TypeError('maxDelayMs must be a positive number');
    }
    this.options = options;
    this.now = options.now ?? Date.now;
    this.maxDelayMs = Math.floor(options.maxDelayMs);
    this.maxPending = positiveOr(options.maxPendingPerStream, DEVICE_EVENT_DEFAULT_MAX_PENDING);
    this.maxAhead = positiveOr(options.maxAhead, DEVICE_EVENT_DEFAULT_MAX_AHEAD);
  }

  /**
   * Accepts one device-originated event. Returns whether it was taken in; an
   * in-order event is released before this returns.
   */
  push(event: DeviceEvent): DeviceEventIngress {
    if (this.closed) return refuse('device_event_sequencer_closed');
    const kind = event?.kind;
    const seq = event?.seq;
    const payload = event?.payload;
    if (
      typeof kind !== 'string' ||
      kind.length === 0 ||
      kind.length > MAX_KIND_LENGTH ||
      typeof payload !== 'string' ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq > DEVICE_EVENT_MAX_SEQUENCE
    ) {
      this.rejected += 1;
      this.options.log?.('device_event_rejected', 'malformed event');
      return refuse('device_event_invalid_sequence');
    }
    const existing = this.streams.get(kind);
    const nextSeq = existing?.nextSeq ?? 1;
    if (seq < nextSeq || existing?.pending.has(seq)) {
      this.duplicates += 1;
      this.options.log?.('device_event_duplicate', `${kind}:${seq}`);
      return refuse('device_event_duplicate');
    }
    if (seq - nextSeq > this.maxAhead) {
      // A device that skips far ahead would move the watermark for every later
      // reading; refuse the event and keep the stream's own position without
      // allocating stream state for unseen kinds.
      this.rejected += 1;
      this.options.log?.('device_event_sequence_jump', `${kind}:${seq}`);
      return refuse('device_event_sequence_jump');
    }
    const state = existing ?? this.streamOf(kind);
    state.pending.set(seq, {
      event: { kind, seq, payload },
      arrivedAt: this.now()
    });
    this.drain(state);
    if (state.pending.size > this.maxPending) {
      this.releaseAll(state, 'pending_overflow');
    }
    return { accepted: true, code: null };
  }

  /**
   * Releases every stream whose oldest held event has waited `maxDelayMs`.
   * The host calls this from its flush path (or a timer); the sequencer never
   * schedules anything itself.
   */
  sweep(): void {
    if (this.closed) return;
    const now = this.now();
    for (const state of this.streams.values()) {
      if (state.pending.size === 0) continue;
      let oldest = Infinity;
      for (const held of state.pending.values()) {
        if (held.arrivedAt < oldest) oldest = held.arrivedAt;
      }
      if (now - oldest >= this.maxDelayMs) this.releaseAll(state, 'delay_window_elapsed');
    }
  }

  status(): DeviceEventSequencerStatus {
    let pending = 0;
    let oldestPendingAt: number | null = null;
    for (const state of this.streams.values()) {
      pending += state.pending.size;
      for (const held of state.pending.values()) {
        if (oldestPendingAt === null || held.arrivedAt < oldestPendingAt) {
          oldestPendingAt = held.arrivedAt;
        }
      }
    }
    return {
      streams: this.streams.size,
      pending,
      delivered: this.delivered,
      refused: this.refused,
      duplicates: this.duplicates,
      skipped: this.skipped,
      rejected: this.rejected,
      oldestPendingAt
    };
  }

  /**
   * Terminal: held events are discarded (they were never delivered), later
   * pushes are refused, and the counters stay readable for the teardown log.
   */
  close(): void {
    this.closed = true;
    for (const state of this.streams.values()) state.pending.clear();
  }

  private streamOf(kind: string): StreamState {
    let state = this.streams.get(kind);
    if (state === undefined) {
      state = { nextSeq: 1, pending: new Map() };
      this.streams.set(kind, state);
    }
    return state;
  }

  /** Releases the contiguous run starting at the watermark. */
  private drain(state: StreamState): void {
    let held = state.pending.get(state.nextSeq);
    while (held !== undefined) {
      state.pending.delete(state.nextSeq);
      this.releaseOne(held);
      state.nextSeq += 1;
      held = state.pending.get(state.nextSeq);
    }
  }

  /**
   * Bounded-wait / bounded-memory exit: the gap ahead of the held run is
   * closed, every held event is released in seq order, and the missing seqs
   * are counted as skipped. This is the only path that advances the watermark
   * over a hole, so a lost reading is an explicit, counted fact.
   */
  private releaseAll(state: StreamState, reason: string): void {
    if (state.pending.size === 0) return;
    const held = [...state.pending.values()].sort((a, b) => a.event.seq - b.event.seq);
    const last = held[held.length - 1];
    if (last === undefined) return;
    const expected = last.event.seq + 1 - state.nextSeq;
    this.skipped += Math.max(0, expected - held.length);
    state.pending.clear();
    state.nextSeq = last.event.seq + 1;
    this.options.log?.(`device_event_gap_${reason}`, String(expected - held.length));
    for (const entry of held) this.releaseOne(entry);
  }

  private releaseOne(held: { event: DeviceEvent; arrivedAt: number }): void {
    const now = this.now();
    const released: ReleasedDeviceEvent = {
      ...held.event,
      arrivedAt: held.arrivedAt,
      delayedMs: Math.max(0, now - held.arrivedAt)
    };
    let accepted: boolean;
    try {
      accepted = this.options.release(released) !== false;
    } catch (error) {
      accepted = false;
      this.options.log?.(
        'device_event_release_failed',
        error instanceof Error ? error.message : String(error)
      );
    }
    if (accepted) this.delivered += 1;
    else {
      this.refused += 1;
      this.options.log?.('device_event_release_refused', `${held.event.kind}:${held.event.seq}`);
    }
  }
}

function refuse(code: DeviceEventIngressCode): DeviceEventIngress {
  return { accepted: false, code };
}

function positiveOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}
