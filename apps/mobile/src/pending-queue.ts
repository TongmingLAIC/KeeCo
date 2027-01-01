/**
 * M1 offline write queue (A05 host side, design E/07).
 *
 * M1 keeps writes made offline in a durable local queue and drains it when a
 * connection returns. This module is only the queue engine: it knows order,
 * identity, bounds and refusal classes, and nothing about HTTP, sync watermarks
 * or conflict resolution — those stay with the owners that define them
 * (A03 sync, A02 authorization). The durable store is injected
 * (`pending-queue-sqlite.ts` is the SQLite-backed one) and so is the sender,
 * so the engine is browser-safe and testable without a device.
 *
 * Rules encoded here, each with a reason:
 *
 * - Strict FIFO by durable append order. An entry that cannot be sent halts the
 *   drain; later writes are never sent around it, because later writes may
 *   depend on it and the host cannot know that it is safe.
 * - Every entry carries a stable idempotency `key`. The queue removes an entry
 *   only after the sender confirms, so a crash between commit and removal
 *   replays the same key — the server-side dedupe is the authority, never this
 *   queue.
 * - A transient failure (network, 5xx, timeout) halts the drain and keeps the
 *   entry; an unclassified error is treated as transient, because only an
 *   explicit terminal classification may stop a user's write.
 * - A terminal refusal (authorization revoked, validation, conflict) moves the
 *   entry to `quarantined` and stops the drain. The queue never drops it and
 *   never sends it again until the host resolves it explicitly with
 *   `resolve(id, 'retry' | 'discard')`.
 * - Bounds refuse new entries (`mobile_queue_full`) instead of evicting old
 *   ones: silently losing a write the user already made is the one failure
 *   this queue exists to prevent. Quarantined entries count toward the bound,
 *   so a stuck write is surfaced as pressure, not hidden.
 */

export type MobilePendingWriteState = 'pending' | 'quarantined';

export interface MobilePendingQuarantine {
  /** Refusal code from the sender, stored verbatim for display. */
  reason: string;
  at: number;
}

export interface MobilePendingWrite {
  /** Client-assigned identity; stable across retries and process restarts. */
  id: string;
  /** Server-facing idempotency key; never reused for a different payload. */
  key: string;
  /** Opaque target label chosen by the host; the queue never parses it. */
  target: string;
  /** Opaque serialized body, stored byte for byte. */
  body: string;
  createdAt: number;
  /** Failed send attempts; reset only by a human retry decision. */
  attempts: number;
  state: MobilePendingWriteState;
  /** Set exactly when `state === 'quarantined'`. */
  quarantine: MobilePendingQuarantine | null;
}

/** Durable storage the engine writes through; `list` must return durable append order. */
export interface MobilePendingWriteStore {
  coordinate?<T>(work: () => Promise<T>): Promise<T>;
  list(): Promise<readonly MobilePendingWrite[]>;
  append(entry: MobilePendingWrite): Promise<void>;
  update(entry: MobilePendingWrite): Promise<void>;
  remove(id: string): Promise<void>;
}

/** What the sender may do with one entry: resolve, or throw. */
export interface MobilePendingWriter {
  /**
   * Delivers one entry. Resolving means the server committed it under `key`;
   * throwing `MobileSendFailure` states whether a retry could ever succeed.
   */
  send(entry: MobilePendingWrite): Promise<void>;
}

export type MobileSendFailureKind = 'transient' | 'terminal';

export class MobileSendFailure extends Error {
  constructor(
    readonly kind: MobileSendFailureKind,
    readonly code: string,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'MobileSendFailure';
  }
}

export type MobileEnqueueRefusal =
  'mobile_queue_full' | 'mobile_queue_identity_conflict' | 'mobile_queue_invalid_entry';

export type MobileEnqueueOutcome =
  | { ok: true; entry: MobilePendingWrite; duplicate: boolean }
  | { ok: false; reason: MobileEnqueueRefusal; detail: string };

export type MobileDrainOutcome =
  | { state: 'offline'; pending: number; quarantined: number }
  /** Nothing sendable is left; quarantined entries may still need a decision. */
  | { state: 'drained'; sent: number; remaining: 0; quarantined: number }
  /**
   * The drain stopped with entries still pending: a transient failure, or a
   * write that arrived while the pass was running (`mobile_queue_entries_added`).
   * Nothing was dropped; the next drain sends them in their own order.
   */
  | { state: 'halted'; sent: number; remaining: number; quarantined: number; code: string }
  /** A terminal refusal quarantined `id` and stopped the drain. */
  | {
      state: 'quarantined';
      sent: number;
      remaining: number;
      quarantined: number;
      code: string;
      id: string;
    };

export interface MobilePendingQueueLimits {
  /** Entries (pending + quarantined) the queue will hold. Default 500. */
  maxEntries?: number;
  /** Total body bytes the queue will hold. Default 4 MiB. */
  maxBytes?: number;
}

export interface MobilePendingQueueOptions extends MobilePendingQueueLimits {
  store: MobilePendingWriteStore;
  writer: MobilePendingWriter;
  now: () => number;
  /** Evaluated at drain time, never cached: connectivity changes underneath. */
  online: () => boolean;
}

export interface MobilePendingQueue {
  /**
   * Appends one write. Never sends: the host drains explicitly, so ordering
   * stays deterministic even when several screens enqueue at once.
   */
  enqueue(input: {
    id: string;
    key: string;
    target: string;
    body: string;
    createdAt?: number;
  }): Promise<MobileEnqueueOutcome>;
  /** Single-flight: concurrent callers share the same run. */
  drain(): Promise<MobileDrainOutcome>;
  list(): Promise<readonly MobilePendingWrite[]>;
  /**
   * The host's explicit decision on a quarantined entry: `retry` clears the
   * quarantine and resets the retry budget, `discard` removes the
   * entry. An unknown id returns `undefined`; a no-op decision on a pending
   * entry returns it unchanged.
   */
  resolve(id: string, decision: 'retry' | 'discard'): Promise<MobilePendingWrite | undefined>;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_IDENTITY_LENGTH = 200;
const MAX_TARGET_LENGTH = 200;

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const enqueueLocks = new WeakMap<MobilePendingWriteStore, Promise<unknown>>();

const countPending = (entries: readonly MobilePendingWrite[]): number =>
  entries.filter((entry) => entry.state === 'pending').length;

const countQuarantined = (entries: readonly MobilePendingWrite[]): number =>
  entries.length - countPending(entries);

/** An unclassified throw is transient; only an explicit terminal stops a write. */
const classifySendFailure = (error: unknown): { kind: MobileSendFailureKind; code: string } => {
  if (error instanceof MobileSendFailure) return { kind: error.kind, code: error.code };
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return { kind: 'transient', code: typeof code === 'string' ? code : 'mobile_send_failed' };
};

const isBoundedText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit;

export function createMobilePendingQueue(options: MobilePendingQueueOptions): MobilePendingQueue {
  const { store, writer, now, online } = options;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError('maxEntries 必须是正安全整数。');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('maxBytes 必须是正安全整数。');
  }

  let drainRun: Promise<MobileDrainOutcome> | undefined;

  const enqueue: MobilePendingQueue['enqueue'] = async (input) => {
    if (
      !isBoundedText(input.id, MAX_IDENTITY_LENGTH) ||
      !isBoundedText(input.key, MAX_IDENTITY_LENGTH) ||
      !isBoundedText(input.target, MAX_TARGET_LENGTH) ||
      typeof input.body !== 'string'
    ) {
      return {
        ok: false,
        reason: 'mobile_queue_invalid_entry',
        detail: 'id, key and target must be non-empty bounded strings; body must be a string.'
      };
    }
    const entries = await store.list();
    const existing = entries.find((entry) => entry.id === input.id);
    if (existing !== undefined) {
      const same =
        existing.key === input.key &&
        existing.target === input.target &&
        existing.body === input.body;
      return same
        ? { ok: true, entry: existing, duplicate: true }
        : {
            ok: false,
            reason: 'mobile_queue_identity_conflict',
            detail: `${input.id} already queued different content; a write identity is immutable.`
          };
    }
    const bodyBytes = utf8Bytes(input.body);
    if (bodyBytes > maxBytes) {
      return {
        ok: false,
        reason: 'mobile_queue_full',
        detail: `one write of ${bodyBytes} bytes exceeds the ${maxBytes}-byte queue budget`
      };
    }
    if (entries.length >= maxEntries) {
      return {
        ok: false,
        reason: 'mobile_queue_full',
        detail: `queue holds ${entries.length} of ${maxEntries} entries; the host must drain or resolve it.`
      };
    }
    const heldBytes = entries.reduce((total, entry) => total + utf8Bytes(entry.body), 0);
    if (heldBytes + bodyBytes > maxBytes) {
      return {
        ok: false,
        reason: 'mobile_queue_full',
        detail: `queue holds ${heldBytes} of ${maxBytes} body bytes; the host must drain or resolve it.`
      };
    }
    const entry: MobilePendingWrite = {
      id: input.id,
      key: input.key,
      target: input.target,
      body: input.body,
      createdAt: input.createdAt ?? now(),
      attempts: 0,
      state: 'pending',
      quarantine: null
    };
    await store.append(entry);
    return { ok: true, entry, duplicate: false };
  };

  const drainOnce = async (): Promise<MobileDrainOutcome> => {
    const entries = await store.list();
    if (!online()) {
      return {
        state: 'offline',
        pending: countPending(entries),
        quarantined: countQuarantined(entries)
      };
    }
    let sent = 0;
    for (const entry of entries) {
      if (entry.state === 'quarantined')
        return {
          state: 'quarantined',
          sent,
          remaining: countPending(entries) - sent,
          quarantined: countQuarantined(entries),
          code: entry.quarantine!.reason,
          id: entry.id
        };
      try {
        await writer.send(entry);
      } catch (error) {
        const failure = classifySendFailure(error);
        const attempts = entry.attempts + 1;
        const attempted = { ...entry, attempts };
        if (failure.kind === 'transient' && attempts < 5) {
          await store.update(attempted);
          const remaining = await store.list();
          return {
            state: 'halted',
            sent,
            remaining: countPending(remaining),
            quarantined: countQuarantined(remaining),
            code: failure.code
          };
        }
        const quarantined = {
          ...attempted,
          state: 'quarantined' as const,
          quarantine: {
            reason: failure.kind === 'transient' ? 'mobile_queue_retry_exhausted' : failure.code,
            at: now()
          }
        };
        await store.update(quarantined);
        const remaining = await store.list();
        return {
          state: 'quarantined',
          sent,
          remaining: countPending(remaining),
          quarantined: countQuarantined(remaining),
          code: quarantined.quarantine.reason,
          id: entry.id
        };
      }
      await store.remove(entry.id);
      sent += 1;
    }
    // The pass only sends the snapshot it started with. `enqueue` is not
    // blocked by the single-flight run, so a write can land while we are
    // sending; it stays queued and the outcome must say so rather than report
    // an empty queue the host could trust.
    const remaining = await store.list();
    const pendingLeft = countPending(remaining);
    const quarantined = countQuarantined(remaining);
    if (pendingLeft > 0) {
      return {
        state: 'halted',
        sent,
        remaining: pendingLeft,
        quarantined,
        code: 'mobile_queue_entries_added'
      };
    }
    return { state: 'drained', sent, remaining: 0, quarantined };
  };

  return {
    enqueue(input) {
      if (store.coordinate) return store.coordinate(() => enqueue(input));
      const next = (enqueueLocks.get(store) ?? Promise.resolve())
        .catch(() => {})
        .then(() => enqueue(input));
      enqueueLocks.set(store, next);
      return next;
    },
    drain() {
      drainRun ??= drainOnce().finally(() => {
        drainRun = undefined;
      });
      return drainRun;
    },
    list() {
      return store.list();
    },
    async resolve(id, decision) {
      const entry = (await store.list()).find((candidate) => candidate.id === id);
      if (entry === undefined) return undefined;
      if (decision === 'discard') {
        await store.remove(id);
        return entry;
      }
      if (entry.state !== 'quarantined') return entry;
      const retried = { ...entry, attempts: 0, state: 'pending' as const, quarantine: null };
      await store.update(retried);
      return retried;
    }
  };
}

/** Human-facing row state; never invents a synced state the queue cannot know. */
export function mobilePendingWriteLabel(entry: MobilePendingWrite): {
  label: string;
  tone: 'pending' | 'failed';
} {
  if (entry.state === 'quarantined') {
    return {
      label: `未同步 · 需要处理（${entry.quarantine?.reason ?? 'unknown'}）`,
      tone: 'failed'
    };
  }
  return entry.attempts > 0
    ? { label: `待同步 · 已重试 ${entry.attempts} 次`, tone: 'pending' }
    : { label: '待同步', tone: 'pending' };
}
