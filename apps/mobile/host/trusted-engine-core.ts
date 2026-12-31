/**
 * Generic trusted-engine mechanics (phase 3, 2026-10-22; ABI pinned in
 * apps/mobile/TRUSTED-ABI.md).
 *
 * Everything the seam needs that is NOT business logic: once-only
 * initialization, synchronous admission gates with serialized async
 * lifecycle work, bounded pending-call correlation, settlement envelopes
 * through the host sink, bounded local cancellation facts, retryable close.
 * Business entries (`trusted-entries.ts`) register named handlers and
 * lifecycle hooks on this core; the core knows nothing about identity.
 *
 * Contracts this module enforces on every host:
 *
 * - ADMISSION gates close SYNCHRONOUSLY at request time: `suspend()` and
 *   `close()` mark admission suspended/closed before any async work is
 *   queued, so an invoke issued immediately after either call is refused.
 *   Lifecycle work (initialize hook, suspend drain, resume revalidation,
 *   resource release) is serialized on one chain behind those gates.
 * - A pending callId may not be reused: a duplicate invoke throws a typed
 *   host-misuse error SYNCHRONOUSLY (never a settlement — a settlement with
 *   that callId would steal the original waiter) and is checked BEFORE the
 *   admission errors, so a duplicate after suspend cannot cross-settle.
 * - A call stays correlated (in the pending map) until its settlement has
 *   actually been DELIVERED through the sink, not merely computed; drain is
 *   a documented barrier over everything ADMITTED before the call to drain
 *   (a snapshot of the real task chains plus tracked refusal deliveries).
 *   Lifecycle serialization alone does not stop invoke.
 * - Every envelope is validated (shared validator) BEFORE it crosses the
 *   sink; if the sink throws, the delivery failure is recorded
 *   (`outcome_unknown`, surfaced in `sinkFailures()`) — never an unhandled
 *   rejection, never a duplicated settlement, never a claimed delivery.
 * - `cancel(callId)` is LOCAL DELIVERY SUPPRESSION: the in-flight work
 *   stays tracked until it drains, committed database work stands, the late
 *   result is superseded by `trusted_cancelled`. The core has NO timers:
 *   deadlines and forced teardown are NATIVE obligations (TRUSTED-ABI.md
 *   §3); on forced teardown without drain the outcome of in-flight calls is
 *   unknown.
 * - close(): concurrent callers JOIN the same attempt; while the attempt
 *   runs the state is `closing` (closed to admission, outcome pending); a
 *   FAILED release keeps admission closed (state `close_failed` — an actual
 *   failure is asserted, not a pending attempt) so nothing new is admitted,
 *   and an EXPLICIT later close() retries the release.
 * - Records are bounded: cancellation facts capped FIFO (4× the pending
 *   bound), pending correlation is a Map that dies with the engine — not a
 *   second run ledger.
 *
 * No Node builtin, no DOM API: this file runs inside the trusted bundle.
 */
import {
  KEECO_TRUSTED_ABI_MAJOR,
  KEECO_TRUSTED_ABI_MINOR,
  KEECO_TRUSTED_MAX_PENDING_CALLS,
  isValidTrustedCallId,
  validateTrustedInitializePayload,
  validateTrustedSettlement,
  type TrustedFailureCode,
  type TrustedInitializePayload,
  type TrustedSettlement
} from '../src/trusted-abi.js';

/** Host sink the native shell provides at `install`. */
export interface TrustedHostSink {
  settle(callId: string, envelope: TrustedSettlement): void;
}

/** A named entry handler: receives the validated payload, resolves a result. */
export type TrustedEntryHandler = (payload: unknown) => Promise<unknown>;

export interface TrustedResultTransport {
  begin(entry: string, payload: unknown, callId: string): Promise<void>;
  prepare(callId: string, result: unknown): Promise<unknown>;
  releaseCall(callId: string): void;
  finishCall(callId: string): void;
  invalidate(): void;
}

export interface TrustedEngineHooks {
  /** Runs inside initialize, after payload validation, exactly once. */
  onInitialize(payload: TrustedInitializePayload): Promise<void>;
  /** Revalidate on resume (facility state may have changed while away). */
  onResume(): Promise<void>;
  onSuspend?(): Promise<void>;
  /** Android's explicit bounded device window; retire unrelated work without closing its device binding. */
  onDeviceWindow?(): Promise<void>;
  /** Release resources; must be idempotent (a failed close may be retried). */
  onClose(): Promise<void>;
}

/**
 * What `state()` reports. `closing` = a close attempt is in flight (already
 * closed to admission, release outcome pending); `close_failed` asserts an
 * actual failed release and stays closed to admission until an explicit
 * retry; `closed` = released.
 */
export type TrustedEngineState =
  'constructed' | 'ready' | 'suspended' | 'closing' | 'closed' | 'close_failed';

/** Bounded FIFO for call-scoped records (cancellation facts, sink failures). */
class BoundedCallRecords<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly capacity: number) {}
  set(callId: string, value: V): void {
    if (this.map.size >= this.capacity && !this.map.has(callId)) {
      const oldest = this.map.keys().next();
      if (!oldest.done) this.map.delete(oldest.value);
    }
    this.map.set(callId, value);
  }
  get(callId: string): V | undefined {
    return this.map.get(callId);
  }
  list(): readonly string[] {
    return [...this.map.keys()];
  }
}

/**
 * Typed, bounded failure an entry throws to reach the settlement envelope:
 * the code and the fixed detail string cross the seam, nothing else does.
 */
export class TrustedEntryFailure extends Error {
  constructor(
    readonly code: TrustedFailureCode,
    readonly detail: string
  ) {
    super(detail);
    this.name = 'TrustedEntryFailure';
  }
}

export class TrustedEngineCoreError extends Error {
  constructor(
    readonly code:
      | 'trusted_host_invalid'
      | 'trusted_entry_conflicting'
      | 'trusted_state_invalid'
      | 'trusted_facility_invalid',
    message: string
  ) {
    super(message);
    this.name = 'TrustedEngineCoreError';
  }
}

/** Terminal outcome of one call, as `cancel` and diagnostics read it back. */
export type TrustedCallFact = 'cancelled' | 'already_settled' | 'outcome_unknown';

/** One in-flight call: cancellation mark plus the REAL chain through delivery. */
interface PendingCall {
  entry: string;
  settled: boolean;
  cancelled: boolean;
  done: Promise<void>;
}

/** Bundle-facing `install(host)` result — the object native drives. */
export interface TrustedEngineInstance {
  abi: { major: number; minor: number };
  state(): TrustedEngineState;
  initialize(payload: unknown): Promise<void>;
  invoke(entry: string, payload: unknown, callId: string): void;
  cancel(callId: string): TrustedCallFact | 'unknown';
  drain(): Promise<void>;
  suspend(): Promise<void>;
  enterDeviceWindow(): Promise<void>;
  leaveDeviceWindow(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
  /** CallIds whose settlement the sink refused/throw on — outcome unknown. */
  sinkFailures(): readonly string[];
}

/**
 * Builds the engine the bundle's `install` returns. `host.settle` is the only
 * host surface used; native owns the queue that calls into the engine.
 */
export function createTrustedEngineCore(definitions: {
  host: unknown;
  entries: ReadonlyMap<string, TrustedEntryHandler>;
  hooks: TrustedEngineHooks;
  resultTransport?: TrustedResultTransport;
}): TrustedEngineInstance {
  const { host, hooks } = definitions;
  if (!isObject(host) || typeof host['settle'] !== 'function') {
    throw new TrustedEngineCoreError(
      'trusted_host_invalid',
      'the trusted host must provide settle(callId, envelope)'
    );
  }
  const settleRaw = (host['settle'] as TrustedHostSink['settle']).bind(host);
  const entries = definitions.entries;

  /** Synchronous admission gate: set by invoke checks, suspend and close. */
  let admission: 'open' | 'suspended' | 'closed' = 'open';
  let deviceWindow = false;
  const deviceContinuations = new Set([
    'device.execution.status',
    'device.execution.observe',
    'device.execution.act',
    'device.execution.close'
  ]);
  /** Async lifecycle phase, only meaningful while admission is open. */
  let phase: 'constructed' | 'ready' = 'constructed';
  /** Close outcome once admission is closed (state = closed | close_failed). */
  let closeSucceeded = false;

  /**
   * FRESH admission read. Code that resumes after an `await` MUST go through
   * this accessor rather than reading the closure variable directly: the
   * gate may legitimately flip to `closed` while suspended at the await
   * (close-during-initialize), and TypeScript would otherwise carry the
   * pre-await narrowing across the await and flag — or misjudge — the
   * re-read. No `as` workaround: the accessor's return type is the real
   * declared union of the gate.
   */
  const admissionNow = (): 'open' | 'suspended' | 'closed' => admission;
  const pending = new Map<string, PendingCall>();
  const facts = new BoundedCallRecords<TrustedCallFact>(KEECO_TRUSTED_MAX_PENDING_CALLS * 4);
  const sinkFailures = new BoundedCallRecords<true>(KEECO_TRUSTED_MAX_PENDING_CALLS);
  /** Delivery microtasks for settlements that are NOT pending calls
   * (admission refusals) — tracked so drain covers them too. */
  const refusalDeliveries = new Set<Promise<void>>();
  let initializations = 0;
  let closeAttempt: Promise<void> | null = null;
  let suspensionDrained = true;

  // ONE serialized chain for async lifecycle work. It does NOT gate invoke
  // (admission does that synchronously); it orders initialize → suspend's
  // drain → resume's revalidation → close's release.
  let lifecycle: Promise<unknown> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = lifecycle.then(operation, operation);
    // A failed step must not poison the chain for the next submission.
    lifecycle = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  /**
   * Asynchronous settlement delivery: validates the envelope with the shared
   * validator first (the trusted side of the seam), then hands it to the
   * sink in a REAL microtask. BOTH the validation and the sink call are
   * caught: a malformed envelope or a throwing sink records
   * `outcome_unknown` — never an unhandled rejection, never a duplicated
   * settlement, never a claimed delivery. `pending` entries are removed by
   * the caller only after this resolves — correlation survives until
   * delivery.
   */
  const deliver = (callId: string, envelope: TrustedSettlement): Promise<void> =>
    Promise.resolve().then(() => {
      let validated: ReturnType<typeof validateTrustedSettlement>;
      try {
        validated = validateTrustedSettlement(envelope);
      } catch {
        // Hostile envelope: refuse honestly, never an unhandled error.
        sinkFailures.set(callId, true);
        facts.set(callId, 'outcome_unknown');
        return;
      }
      if (!validated.ok) {
        sinkFailures.set(callId, true);
        facts.set(callId, 'outcome_unknown');
        return;
      }
      try {
        settleRaw(callId, validated.value);
      } catch {
        // Never duplicate, never claim delivery: record the honest outcome.
        sinkFailures.set(callId, true);
        facts.set(callId, 'outcome_unknown');
      }
    });

  /** A refusal delivery that drain must also cover (not a pending call). */
  const deliverRefusal = (callId: string, code: TrustedFailureCode, detail: string): void => {
    const delivery = deliver(callId, {
      kind: 'completion',
      callId,
      ok: false,
      failure: { code, detail }
    });
    refusalDeliveries.add(delivery);
    void delivery.then(() => {
      refusalDeliveries.delete(delivery);
    });
  };

  /**
   * Barrier over everything ADMITTED (or refused) before now: each pending
   * call's real chain (handler + delivery, since pending is cleared only
   * after delivery) plus still-in-flight refusal deliveries. Snapshot
   * semantics, documented in TRUSTED-ABI.md §3.
   */
  const barrier = (): Promise<void> => {
    const tracked = [...[...pending.values()].map((call) => call.done), ...refusalDeliveries];
    return Promise.all(tracked).then(() => undefined);
  };

  const settleThrough = (
    call: PendingCall,
    callId: string,
    build: () => TrustedSettlement
  ): Promise<void> => {
    call.settled = true;
    facts.set(callId, 'already_settled');
    let envelope: TrustedSettlement;
    try {
      envelope = build();
    } catch {
      envelope = failure(callId, 'trusted_entry_failed', 'the trusted entry failed');
    }
    return deliver(callId, envelope).finally(() => {
      // Correlation survives until the delivery actually finished — removed
      // in `finally` so no path leaves a settled call pending forever.
      pending.delete(callId);
      definitions.resultTransport?.finishCall(callId);
    });
  };

  const failure = (
    callId: string,
    code: TrustedFailureCode,
    detail: string
  ): TrustedSettlement => ({
    kind: 'completion',
    callId,
    ok: false,
    failure: { code, detail }
  });

  return {
    abi: { major: KEECO_TRUSTED_ABI_MAJOR, minor: KEECO_TRUSTED_ABI_MINOR },

    state: (): TrustedEngineState => {
      if (admission === 'closed') {
        if (closeSucceeded) return 'closed';
        // An in-flight attempt is `closing`; `close_failed` asserts an
        // actual failed release (attempt settled, still unreleased).
        return closeAttempt !== null ? 'closing' : 'close_failed';
      }
      if (admission === 'suspended') return 'suspended';
      return phase;
    },

    initialize(payload: unknown): Promise<void> {
      if (admission === 'closed') {
        throw new TrustedEngineCoreError('trusted_state_invalid', '引擎已关闭');
      }
      return serialized(async () => {
        if (admission === 'closed') {
          throw new TrustedEngineCoreError('trusted_state_invalid', '引擎已关闭');
        }
        initializations += 1;
        if (initializations > 1) {
          throw new TrustedEngineCoreError(
            'trusted_state_invalid',
            'initialize is once-only for a trusted engine instance'
          );
        }
        const validated = validateTrustedInitializePayload(payload);
        if (!validated.ok) {
          throw new TrustedEngineCoreError('trusted_facility_invalid', validated.reason);
        }
        // hooks.onInitialize owns fail-closed takeover: on ITS failure it
        // releases everything it acquired (the entries module does), so the
        // engine never holds a leaked half-open facility set.
        await hooks.onInitialize(validated.value);
        // A close may have been requested while the hook ran (the gate may
        // have flipped during the await above — read it FRESH through the
        // accessor): admission already closed means never report readiness;
        // the queued close attempt performs the release.
        if (admissionNow() !== 'closed') phase = 'ready';
      });
    },

    invoke(entry: string, payload: unknown, callId: string): void {
      if (!isValidTrustedCallId(callId)) {
        // Not even a correlation id: nothing to settle; fail loudly to the host.
        throw new TrustedEngineCoreError(
          'trusted_state_invalid',
          'callId must be an opaque correlation string'
        );
      }
      // DUPLICATE FIRST, before any admission error: reusing a pending
      // callId is host misuse that must throw synchronously — settling a
      // failure with that id would steal the original call's waiter.
      if (pending.has(callId)) {
        throw new TrustedEngineCoreError(
          'trusted_entry_conflicting',
          'the callId is already pending on this engine instance'
        );
      }
      if (admission === 'closed') {
        deliverRefusal(callId, 'trusted_already_closed', 'the trusted engine is closed');
        return;
      }
      if (admission === 'suspended') {
        deliverRefusal(
          callId,
          'trusted_admission_suspended',
          'the trusted engine is suspended; resume before invoking entries'
        );
        return;
      }
      if (deviceWindow && !deviceContinuations.has(entry)) {
        deliverRefusal(
          callId,
          'trusted_admission_suspended',
          'only existing device operations may continue in the bounded window'
        );
        return;
      }
      if (phase !== 'ready') {
        deliverRefusal(callId, 'trusted_not_initialized', 'the trusted engine is not initialized');
        return;
      }
      const handler = entries.get(entry);
      if (handler === undefined) {
        deliverRefusal(
          callId,
          'trusted_entry_unknown',
          'no trusted entry is registered for this name'
        );
        return;
      }
      if (pending.size >= KEECO_TRUSTED_MAX_PENDING_CALLS) {
        deliverRefusal(
          callId,
          'trusted_call_overflow',
          'too many concurrent trusted calls are pending'
        );
        return;
      }
      const call: PendingCall = {
        entry,
        settled: false,
        cancelled: false,
        done: Promise.resolve()
      };
      pending.set(callId, call);
      // The handler runs inside a caught wrapper: a synchronous throw or a
      // non-conforming return still settles redacted and still cleans up its
      // pending slot — no leaked pending entry, no unhandled rejection.
      let handlerResult: Promise<unknown>;
      try {
        handlerResult = definitions.resultTransport
          ? (async () => {
              await definitions.resultTransport!.begin(entry, payload, callId);
              if (call.cancelled) {
                definitions.resultTransport!.releaseCall(callId);
                throw new TrustedEntryFailure(
                  'trusted_cancelled',
                  'the trusted call was locally cancelled'
                );
              }
              const result = await handler(payload);
              if (call.cancelled) {
                definitions.resultTransport!.releaseCall(callId);
                return null;
              }
              return definitions.resultTransport!.prepare(callId, result ?? null);
            })()
          : Promise.resolve(handler(payload));
      } catch {
        call.done = settleThrough(call, callId, () =>
          failure(callId, 'trusted_entry_failed', 'the trusted entry failed')
        );
        return;
      }
      call.done = handlerResult.then(
        (result) => {
          if (call.settled) return undefined;
          if (call.cancelled) {
            definitions.resultTransport?.releaseCall(callId);
            // Local fact: delivery suppression; committed work, if any,
            // stands and is NEVER claimed undone.
            return settleThrough(call, callId, () =>
              failure(
                callId,
                'trusted_cancelled',
                'the trusted call was locally cancelled before settlement; committed work, if any, stands'
              )
            );
          }
          const envelope: TrustedSettlement = {
            kind: 'completion',
            callId,
            ok: true,
            result: result ?? null
          };
          // A result OUTSIDE the settlement vocabulary settles as a bounded
          // FIXED typed failure — it must not disappear into a sink failure
          // and leave the host waiter unresolved forever.
          if (!validateTrustedSettlement(envelope).ok) {
            return settleThrough(call, callId, () =>
              failure(
                callId,
                'trusted_entry_failed',
                'the trusted entry returned a result outside the settlement envelope vocabulary'
              )
            );
          }
          return settleThrough(call, callId, () => envelope).then(() => {
            if (sinkFailures.get(callId)) definitions.resultTransport?.releaseCall(callId);
          });
        },
        (error: unknown) => {
          definitions.resultTransport?.releaseCall(callId);
          if (call.settled) return undefined;
          if (call.cancelled) {
            // Cancellation suppresses a late REJECTION exactly as it
            // suppresses a late success — no undo claim either way.
            return settleThrough(call, callId, () =>
              failure(
                callId,
                'trusted_cancelled',
                'the trusted call was locally cancelled before settlement; committed work, if any, stands'
              )
            );
          }
          // Redacted by design: only an entry's OWN TrustedEntryFailure
          // (typed code + fixed bounded detail) crosses; anything else
          // degrades to a generic envelope — raw Error text never does.
          if (
            error instanceof TrustedEntryFailure &&
            error.detail.length > 0 &&
            error.detail.length <= 256
          ) {
            const detail = error.detail.startsWith('result_transfer_')
              ? `${entry}: ${error.detail}`.slice(0, 256)
              : error.detail;
            return settleThrough(call, callId, () => failure(callId, error.code, detail));
          }
          return settleThrough(call, callId, () =>
            failure(callId, 'trusted_entry_failed', 'the trusted entry failed')
          );
        }
      );
      call.done.catch(() => undefined);
    },

    cancel(callId: string): TrustedCallFact | 'unknown' {
      // A completed descriptor still owns a bounded snapshot until consumed.
      definitions.resultTransport?.releaseCall(callId);
      const call = pending.get(callId);
      if (call === undefined) {
        // Terminal history (bounded), or honestly unknown.
        return facts.get(callId) ?? 'unknown';
      }
      if (call.settled) {
        facts.set(callId, 'already_settled');
        return 'already_settled';
      }
      call.cancelled = true;
      facts.set(callId, 'cancelled');
      return 'cancelled';
    },

    drain(): Promise<void> {
      // Barrier over everything already admitted/refused. Deliberately NOT
      // serialized on the lifecycle chain: it observes, it never advances.
      return barrier();
    },

    enterDeviceWindow(): Promise<void> {
      if (admission !== 'open' || phase !== 'ready' || !hooks.onDeviceWindow)
        throw new TrustedEngineCoreError(
          'trusted_state_invalid',
          'device continuation is unavailable'
        );
      deviceWindow = true;
      definitions.resultTransport?.invalidate();
      // Preserve an already-admitted open which caused the Activity transition.
      // Other results are suppressed; the hook stops their owning services.
      for (const call of pending.values())
        if (!deviceContinuations.has(call.entry) && call.entry !== 'device.execution.open')
          call.cancelled = true;
      return serialized(async () => {
        await hooks.onDeviceWindow!();
      });
    },
    leaveDeviceWindow(): Promise<void> {
      if (admission !== 'open' || !deviceWindow)
        throw new TrustedEngineCoreError('trusted_state_invalid', '设备窗口无法恢复');
      return serialized(async () => {
        await hooks.onResume();
        if (admissionNow() !== 'open')
          throw new TrustedEngineCoreError('trusted_state_invalid', '宿主已不再活跃');
        deviceWindow = false;
      });
    },
    suspend(): Promise<void> {
      // Synchronous gate first: invokes issued immediately after this call
      // refuse, even before the drain below runs.
      if (admission === 'closed') {
        throw new TrustedEngineCoreError('trusted_state_invalid', '引擎已关闭');
      }
      admission = 'suspended';
      suspensionDrained = false;
      // Cached reads cannot depend on page-issued release after admission
      // closes; retire them before waiting for queued read calls to drain.
      definitions.resultTransport?.invalidate();
      const gated = barrier();
      return serialized(async () => {
        // Resume is serialized behind this awaited barrier, so admission
        // cannot reopen while the gated calls are still draining.
        await gated;
        await hooks.onSuspend?.();
        suspensionDrained = true;
      });
    },

    resume(): Promise<void> {
      if (admission !== 'suspended') {
        throw new TrustedEngineCoreError(
          'trusted_state_invalid',
          'only a suspended engine can resume'
        );
      }
      return serialized(async () => {
        // A failed suspension retains its owners. Retry their drain before
        // revalidation; the lifecycle chain surviving rejection is not
        // evidence that those resources have actually been released.
        if (!suspensionDrained) {
          await barrier();
          await hooks.onSuspend?.();
          suspensionDrained = true;
        }
        await hooks.onResume();
        // Admission reopens only after successful revalidation; a failed
        // resume leaves the engine suspended (recoverable), never open on
        // unverifiable state. Fresh read: the gate may have flipped to
        // `closed` during the await.
        if (admissionNow() === 'suspended') {
          admission = 'open';
          deviceWindow = false;
        }
      });
    },

    close(): Promise<void> {
      // Synchronous gate: no invoke after this line is admitted, whatever
      // happens to the release below.
      if (admission === 'closed') {
        if (closeAttempt !== null) return closeAttempt; // join the attempt
        if (closeSucceeded) return Promise.resolve(); // idempotent
        // close_failed: an EXPLICIT new close() call retries the release.
      } else {
        admission = 'closed';
      }
      closeSucceeded = false;
      definitions.resultTransport?.invalidate();
      const gated = barrier();
      const attempt = serialized(async () => {
        try {
          await gated;
          await hooks.onClose();
          closeSucceeded = true;
        } finally {
          // Only this attempt's callers are released; a later explicit
          // close() starts a fresh retry rather than joining a settled one.
          if (closeAttempt === attempt) closeAttempt = null;
        }
      });
      closeAttempt = attempt;
      return attempt;
    },

    sinkFailures(): readonly string[] {
      return sinkFailures.list();
    }
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
