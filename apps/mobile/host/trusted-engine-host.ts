/**
 * Reference host driver for the trusted-engine ABI (phase 3, 2026-10-22).
 *
 * The TS-side twin of what native Android/iOS implements around the closed
 * bundle: verify the bundle's advertised ABI (strictly, and the WHOLE engine
 * surface) before installing, provide the settlement sink, drive BOTH calls
 * and lifecycle on ONE serial queue (a queued invoke can therefore never run
 * after a close), validate every envelope that comes back with the shared
 * validators, and surface typed host failures. The bare-engine VM test
 * drives the real bundle through this driver, so the reference behavior is
 * executable, not prose. No Node builtin is imported: a native adaptation
 * (or the Node test harness) supplies the evaluation and facilities.
 *
 * Deadline policy (a NATIVE obligation restated here): the core has no
 * timers, so the HOST owns per-call deadlines — and a deadline is only real
 * with a clock, so adopting REQUIRES an injected `TrustedHostTimer` (the
 * Node test harness supplies real timers OUTSIDE the bare VM; native
 * supplies its native timer). This reference exposes
 * `invoke(entry, payload, { deadlineMs })`; on elapse the waiter resolves
 * with a synthetic host-refusal envelope (`trusted_entry_failed`, fixed
 * detail) — never a fabricated entry result — and a call whose deadline
 * elapsed while still QUEUED is SKIPPED before it ever executes (never
 * abandoned and then run anyway). A settlement that arrives later for that
 * call is still recorded in the bounded history but no longer wakes anyone.
 * `seen` is capped FIFO; a MALFORMED settlement terminates its known waiter
 * with an outcome-unknown refusal instead of silently dropping it; a call
 * still waiting when close completes resolves truthfully (the engine
 * settled nothing for it). Host-side admission is bounded at the engine's
 * own pending bound, counting the UNION of queued executions and live
 * waiters — an expired queued call does not free its slot until its queued
 * op is processed; beyond the bound, invoke refuses immediately with
 * `trusted_call_overflow`.
 *
 * Lifecycle Promise handling, stated consistently with TRUSTED-ABI.md:
 * initialize/suspend/resume/close return Promises to the NATIVE caller
 * directly; ONLY entry invocations travel the settlement sink.
 */
import {
  KEECO_TRUSTED_ABI_MAJOR,
  KEECO_TRUSTED_MAX_PENDING_CALLS,
  parseTrustedAbiVersion,
  validateTrustedSettlement,
  type TrustedFailureCode,
  type TrustedSettlement
} from '../src/trusted-abi.js';

/** The bundle global, as any evaluator exposes it. */
export interface TrustedBundleGlobal {
  readonly abiVersion: string;
  install(host: unknown): {
    abi: { major: number; minor: number };
    state(): string;
    initialize(payload: unknown): Promise<void>;
    invoke(entry: string, payload: unknown, callId: string): void;
    cancel(callId: string): string;
    drain(): Promise<void>;
    suspend(): Promise<void>;
    resume(): Promise<void>;
    close(): Promise<void>;
  };
  /** Facility-free UTF-8 probe (byte values). */
  readonly utf8: { encode(text: string): number[] };
}

/** The whole engine surface a host must find after install. */
const ENGINE_MEMBERS = [
  'abi',
  'state',
  'initialize',
  'invoke',
  'cancel',
  'drain',
  'suspend',
  'resume',
  'close'
] as const;

/** Bounded settlement history: enough to audit, never an unbounded ledger. */
const MAX_RECORDED_SETTLEMENTS = 512;
/** Bounded abandonment records (deadline/abandon outcomes), same principle. */
const MAX_RECORDED_ABANDONMENTS = 256;
/** Default per-call deadline (ms) when the caller does not set one. */
const DEFAULT_DEADLINE_MS = 15_000;

export class TrustedEngineHostError extends Error {
  constructor(
    readonly code: 'trusted_abi_incompatible' | 'trusted_bundle_invalid' | 'trusted_host_invalid',
    message: string
  ) {
    super(message);
    this.name = 'TrustedEngineHostError';
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Minimal timer port so native can substitute its own deadline clock. */
export interface TrustedHostTimer {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TrustedEngineHost {
  readonly engine: ReturnType<TrustedBundleGlobal['install']>;
  /** Serialized admission — the native serial queue's contract, enforced here. */
  invoke(
    entry: string,
    payload: unknown,
    options?: { deadlineMs?: number }
  ): Promise<TrustedSettlement>;
  /** Resolve a waiter NOW with a host refusal; late settlements only record. */
  abandon(callId: string, detail?: string): void;
  cancel(callId: string): string;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  drain(): Promise<void>;
  close(): Promise<void>;
  /** Bounded raw settlements seen so far (audit surface for tests). */
  settlements(): readonly TrustedSettlement[];
  /** CallIds whose waiter was resolved without a bundle settlement. */
  abandoned(): readonly string[];
}

/**
 * Adopts an evaluated bundle global. `hostAbi` is the version THIS host
 * speaks; a major mismatch (either direction) or any non-conforming version
 * string refuses installation typed, before any engine code runs. A
 * deadline `timer` is REQUIRED: per-call deadlines exist only against an
 * injected clock (the Node test harness supplies real timers outside the
 * bare VM; native supplies its own timer).
 */
export function adoptTrustedBundle(
  bundle: unknown,
  hostAbi: { major: number; minor: number },
  timer: TrustedHostTimer
): { engine: ReturnType<TrustedBundleGlobal['install']>; host: TrustedEngineHost } {
  if (
    !isObject(bundle) ||
    typeof bundle['abiVersion'] !== 'string' ||
    typeof bundle['install'] !== 'function'
  ) {
    throw new TrustedEngineHostError(
      'trusted_bundle_invalid',
      'the evaluated code does not expose a keecoTrusted bundle object'
    );
  }
  if (
    !isObject(timer) ||
    typeof timer['setTimeout'] !== 'function' ||
    typeof timer['clearTimeout'] !== 'function'
  ) {
    throw new TrustedEngineHostError(
      'trusted_host_invalid',
      'adopting a trusted bundle requires an injected deadline timer'
    );
  }
  const parsed = parseTrustedAbiVersion(bundle['abiVersion']);
  if (
    !parsed.ok ||
    parsed.major !== hostAbi.major ||
    // A bundle may not silently drop to an older minor than the host speaks.
    (hostAbi.minor > 0 && parsed.minor > hostAbi.minor)
  ) {
    throw new TrustedEngineHostError(
      'trusted_abi_incompatible',
      `bundle advertises trusted ABI ${bundle['abiVersion']}, host speaks ${hostAbi.major}.${hostAbi.minor}`
    );
  }

  const seen: TrustedSettlement[] = [];
  const waiters = new Map<string, ((settlement: TrustedSettlement) => void)[]>();
  /** Ephemeral, bounded by the admission bound: queued executions only. */
  const executions = new Map<string, { expired: boolean }>();
  const abandonedCalls: string[] = [];
  const recordAbandoned = (callId: string): void => {
    abandonedCalls.push(callId);
    if (abandonedCalls.length > MAX_RECORDED_ABANDONMENTS) abandonedCalls.shift();
  };
  let queue: Promise<unknown> = Promise.resolve();

  const record = (settlement: TrustedSettlement): void => {
    seen.push(settlement);
    if (seen.length > MAX_RECORDED_SETTLEMENTS) seen.shift();
    const pending = waiters.get(settlement.callId);
    if (!pending) return;
    waiters.delete(settlement.callId);
    for (const waiter of pending) waiter(settlement);
  };

  const hostRefusalOf = (
    callId: string,
    detail: string,
    code: TrustedFailureCode = 'trusted_entry_failed'
  ): TrustedSettlement => ({
    kind: 'completion',
    callId,
    ok: false,
    failure: { code, detail }
  });

  /** Terminates a known waiter WITHOUT a bundle settlement (truthfully). */
  const abandonWaiters = (callId: string, refusal: TrustedSettlement): void => {
    const waiting = waiters.get(callId);
    if (!waiting) return;
    waiters.delete(callId);
    recordAbandoned(callId);
    for (const waiter of waiting) waiter(refusal);
  };

  /** Outcome-unknown refusal for a delivery that failed validation. */
  const malformedRefusal = (callId: string): TrustedSettlement =>
    hostRefusalOf(
      callId,
      'the engine delivered a malformed settlement; the call outcome is unknown'
    );

  const engine = (bundle['install'] as TrustedBundleGlobal['install'])({
    settle: (callId: string, envelope: TrustedSettlement): void => {
      // The host-side gate: native must never trust an unvalidated
      // settlement. A malformed (or callId-mismatched) delivery TERMINATES
      // its known waiter with an outcome-unknown refusal — never a silent
      // drop that leaves the waiter until deadline.
      let validated: ReturnType<typeof validateTrustedSettlement>;
      try {
        validated = validateTrustedSettlement(envelope);
      } catch {
        abandonWaiters(callId, malformedRefusal(callId));
        return;
      }
      if (!validated.ok || validated.value.callId !== callId) {
        abandonWaiters(callId, malformedRefusal(callId));
        return;
      }
      record(validated.value);
    }
  });
  // Whole-surface check: a half-conforming engine is refused outright.
  if (
    !isObject(engine) ||
    !ENGINE_MEMBERS.every(
      (member) =>
        (member === 'abi' && isObject(engine[member])) ||
        (member !== 'abi' && typeof engine[member] === 'function')
    )
  ) {
    throw new TrustedEngineHostError(
      'trusted_bundle_invalid',
      'the bundle install() did not return a conforming engine'
    );
  }

  let callCounter = 0;
  const mintCallId = (): string => {
    callCounter += 1;
    return `host-${callCounter.toString(16).padStart(6, '0')}`;
  };

  const settleOf = (callId: string): Promise<TrustedSettlement> =>
    new Promise((resolve) => {
      const existing = seen.find((settlement) => settlement.callId === callId);
      if (existing) {
        resolve(existing);
        return;
      }
      waiters.set(callId, [...(waiters.get(callId) ?? []), resolve]);
    });

  /**
   * ONE chain for calls AND lifecycle: a close submitted after an invoke
   * runs after it, and a rejected step never poisons the chain.
   */
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = queue.then(operation, operation);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const host: TrustedEngineHost = {
    engine,
    settlements: () => seen,
    abandoned: () => [...abandonedCalls],
    invoke(
      entry: string,
      payload: unknown,
      options?: { deadlineMs?: number }
    ): Promise<TrustedSettlement> {
      const callId = mintCallId();
      const deadlineMs = options?.deadlineMs ?? DEFAULT_DEADLINE_MS;
      if (typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
        throw new TrustedEngineHostError(
          'trusted_host_invalid',
          'deadlineMs 必须是毫秒正安全整数。'
        );
      }
      // Host-side admission bound over the UNION of queued executions and
      // live waiters: an expired queued call does NOT free its slot until
      // its queued op is actually processed, so a blocked lifecycle queue
      // can never admit an unbounded backlog of expired closures. The same
      // 64 the engine enforces, refused BEFORE queueing.
      let inFlight = executions.size;
      for (const pending of waiters.keys()) {
        if (!executions.has(pending)) inFlight += 1;
      }
      if (inFlight >= KEECO_TRUSTED_MAX_PENDING_CALLS) {
        recordAbandoned(callId);
        return Promise.resolve(
          hostRefusalOf(
            callId,
            'too many concurrent trusted calls are pending on this host',
            'trusted_call_overflow'
          )
        );
      }
      const answer = settleOf(callId);
      const execution = { expired: false };
      executions.set(callId, execution);
      const handle = timer.setTimeout(() => {
        execution.expired = true; // a queued call must never execute after its deadline
        abandonWaiters(
          callId,
          hostRefusalOf(callId, 'the host deadline elapsed before the engine settled')
        );
      }, deadlineMs);
      serialized(async () => {
        executions.delete(callId);
        if (execution.expired) return; // expired while queued: skipped, not run
        try {
          engine.invoke(entry, payload, callId);
        } catch {
          // A synchronous engine refusal resolves the waiter with a host
          // refusal instead of leaving it forever or poisoning the queue.
          abandonWaiters(
            callId,
            hostRefusalOf(callId, 'the trusted call was refused before execution')
          );
        }
      });
      void answer.then(() => timer.clearTimeout(handle));
      return answer;
    },
    abandon(callId: string, detail?: string): void {
      const execution = executions.get(callId);
      if (execution !== undefined) execution.expired = true;
      abandonWaiters(
        callId,
        hostRefusalOf(callId, detail ?? 'the host abandoned the call before settlement')
      );
    },
    cancel(callId: string): string {
      return engine.cancel(callId);
    },
    suspend(): Promise<void> {
      return serialized(() => engine.suspend());
    },
    resume(): Promise<void> {
      return serialized(() => engine.resume());
    },
    drain(): Promise<void> {
      return serialized(() => engine.drain());
    },
    close(): Promise<void> {
      return serialized(async () => {
        await engine.close();
        // Truthful teardown: after a completed close, waiters still pending
        // will never receive an engine settlement — resolve them as
        // abandoned (outcome unknown), never fabricated, never dropped.
        for (const callId of [...waiters.keys()]) {
          const execution = executions.get(callId);
          if (execution !== undefined) execution.expired = true;
          abandonWaiters(
            callId,
            hostRefusalOf(
              callId,
              'the engine closed before the call settled; the call outcome is unknown'
            )
          );
        }
      });
    }
  };
  return { engine, host };
}

export const TRUSTED_HOST_ABI = { major: KEECO_TRUSTED_ABI_MAJOR, minor: 0 };
