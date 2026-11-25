/**
 * M2 device-local execution adaptation (A05 host side, design E/07).
 *
 * M2 is "M1 plus a device-local Run/call ledger **and supported independent
 * execution**". `run-ledger.ts` opens the ledger; this module adds the
 * executor over that SAME durable ledger and nothing else:
 *
 * - `AgentRunService` (agent-runtime's one execution authority) over the
 *   mobile RunStore, with exactly the targets this host says the device may
 *   execute. No wrapper type and no second authority: the returned `service`
 *   IS the service, so hosts that need submission/recovery semantics use the
 *   same object the desktop composition uses.
 * - A foreground single-flight pass that runs `recover()` then
 *   `dispatchReady()` — the same two-lane pass every host pump drives. It
 *   mirrors `createPersonalLocalExecutionPump` decision-for-decision (one
 *   pass at a time; kicks while a pass runs collapse into "again"; each phase
 *   is fault-isolated and its failure is reported, never fatal; `stop()`
 *   waits out the in-flight pass). It is restated here instead of imported
 *   because `@keeco/execution-plane` is the Node integration hub: importing
 *   its barrel for one 40-line pump would drag the full 26-package closure
 *   (Cordis, pg, office, automation) into the device bundle. The pump owns no
 *   policy and no durable fact — the ledger stays the authority.
 *
 * Ownership: the caller owns the driver and the ledger (`openMobileRunLedger`)
 * and keeps owning them. This module opens no file, creates no store and
 * closes nothing; `stop()` only stops the timer and waits for the current
 * pass.
 *
 * Honesty, stated rather than worked around:
 *
 * - No target, no execution. Construction refuses a target list in which no
 *   target declares `model.generate`
 *   (`mobile_execution_requires_model_target`): with no model target every
 *   dispatched call can only converge a FAILED attempt
 *   (`no_execution_target`), never a result. A host without a model target
 *   keeps the ledger-only M2 seam instead — it must not open a lane that
 *   manufactures failures.
 * - Nothing here is a background service. The timer is unref'd by default,
 *   the host decides when the lane exists, and `backgroundResidency` stays
 *   false. A killed process leaves only the durable lease, which the next
 *   instance's `recover()` converges — runs are never replayed from memory.
 * - The model target itself (catalog + sealed credentials) is the host's
 *   composition, exactly as on the desktop (`createPersonalLocalModelTarget`
 *   over the host's own catalog). This adaptation never invents one and
 *   never falls back to an echo client.
 *
 * Not re-exported from the browser-safe barrel: an M0/M1 PWA must never pull
 * the execution stack in.
 */

import {
  AgentRunService,
  MODEL_CAPABILITY_ID,
  type CallDecisionPolicy,
  type ExecutionTarget,
  type RunScope
} from '@keeco/agent-runtime';

import type { MobileRunLedgerPorts } from './run-ledger.js';

type MobileSubmitArgs = Parameters<AgentRunService['submit']>;
type MobileSubmitResult = Awaited<ReturnType<AgentRunService['submit']>>;

export interface MobileExecutionOptions {
  /** The ledger opened by `openMobileRunLedger` on this host's owner driver. */
  readonly ports: MobileRunLedgerPorts;
  /** Process authority this service may advance (e.g. `personal-local`). */
  readonly authority: string;
  /** Tenant/workspace scope resolved from the local actor; never invented. */
  readonly scope: RunScope;
  /**
   * What this device may execute. Required and non-empty in the model sense:
   * a list with no `model.generate` capability is refused at construction.
   */
  readonly targets: readonly ExecutionTarget[];
  /** Writer lease window; same default as AgentRunService (120 s). */
  readonly leaseTtlMs?: number;
  readonly now?: () => Date;
  readonly makeId?: (prefix: string) => string;
  /** Pass interval (default 5000 ms, the API floor). */
  readonly intervalMs?: number;
  /** Pass-reporting hook; must not throw (a throwing hook loses one report). */
  readonly onError?: (error: unknown, phase: 'recover' | 'dispatch') => void;
  /** Detach the timer from the event loop (default true). */
  readonly unref?: boolean;
  /**
   * Answers for tool calls. Composed by the host from its permission policy; this
   * module stays out of that closure. Without one nothing asks: a read proceeds and
   * anything else is refused with the reason stated.
   */
  readonly approvalPolicy?: CallDecisionPolicy;
}

export interface MobileExecutionCapabilities {
  /** True by construction: a model-capable target had to be supplied. */
  readonly localExecution: true;
  /** How many targets this device declared. */
  readonly targets: number;
  readonly backgroundResidency: false;
  readonly pluginShell: false;
  readonly executionRequiresTarget: true;
}

export interface MobileExecution {
  /** The one execution authority. Submit/recover/dispatch live here. */
  readonly service: AgentRunService;
  /**
   * `service.submit(...)` plus a wake on `created` AND `duplicate` (a crash
   * after the durable write but before the wake must not leave the accepted
   * run waiting for the interval).
   */
  submit(...args: MobileSubmitArgs): Promise<MobileSubmitResult>;
  /** Immediate single-flight pass; safe to call from any event. */
  kick(): void;
  /** Start interval ticks; idempotent. */
  start(): void;
  /** Stop ticks and wait out any in-flight pass. The ledger stays open. */
  stop(): Promise<void>;
  capabilities(): MobileExecutionCapabilities;
}

/**
 * Opens the M2 executor over an already-open mobile ledger. Fails closed on a
 * target list that cannot execute a model call — see the module comment.
 */
export function openMobileExecution(options: MobileExecutionOptions): MobileExecution {
  const { ports } = options;
  if (ports === null || typeof ports !== 'object' || ports.store === undefined) {
    throw new TypeError('openMobileExecution requires the ports from openMobileRunLedger()');
  }
  const targets = [...options.targets];
  if (!targets.some((target) => target.canExecute(MODEL_CAPABILITY_ID))) {
    // Not a warning: a service without a model-capable target can only turn
    // accepted runs into `no_execution_target` failures. The honest M2 host
    // without a model configuration keeps the ledger and does not open this.
    throw new TypeError(
      'mobile_execution_requires_model_target: no target declares model.generate; keep the ledger-only M2 seam instead'
    );
  }
  const service = new AgentRunService({
    store: ports.store,
    targets,
    authority: options.authority,
    scope: options.scope,
    ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.makeId === undefined ? {} : { makeId: options.makeId }),
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {})
  });

  const intervalMs = Math.max(1, Math.floor(options.intervalMs ?? 5_000));
  const onError = options.onError ?? (() => undefined);
  let ticking = false;
  let again = false;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let settled: Promise<void> = Promise.resolve();

  // The same fault isolation as the desktop pump: a recover failure must not
  // hide a dispatchable outbox behind it, and neither may kill the loop.
  const report = (error: unknown, phase: 'recover' | 'dispatch'): void => {
    try {
      onError(error, phase);
    } catch {
      // A reporting hook that throws is a composition bug; losing one report
      // must never turn the pass into an unhandled rejection.
    }
  };
  const runPass = async (): Promise<void> => {
    try {
      await service.recover();
    } catch (error) {
      report(error, 'recover');
    }
    try {
      await service.dispatchReady();
    } catch (error) {
      report(error, 'dispatch');
    }
  };
  const kick = (): void => {
    if (closed) return;
    if (ticking) {
      again = true;
      return;
    }
    ticking = true;
    settled = (async () => {
      try {
        do {
          again = false;
          await runPass();
        } while (again && !closed);
      } finally {
        ticking = false;
      }
    })();
  };

  return {
    service,
    async submit(...args) {
      const result = await service.submit(...args);
      if (result.outcome === 'created' || result.outcome === 'duplicate') kick();
      return result;
    },
    kick,
    start() {
      if (closed || timer) return;
      timer = setInterval(kick, intervalMs);
      if (options.unref !== false) timer.unref();
    },
    async stop() {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await settled;
    },
    capabilities() {
      return {
        localExecution: true,
        targets: targets.length,
        backgroundResidency: false,
        pluginShell: false,
        executionRequiresTarget: true
      };
    }
  };
}
