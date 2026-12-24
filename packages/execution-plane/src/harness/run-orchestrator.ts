/**
 * Business-entry run orchestration (handoff B08, C10.15; §27 R01; §28
 * F02.3/F03).
 *
 * Every business entry — collaboration, automation, workflow, A2A, ACP —
 * asks ONE port to run an agent run. The port is an explicit either/or:
 * when the process has a mounted harness generation, the run goes through
 * the AgentRunBridge bound to THAT generation (the DSH single inner loop,
 * with the generation's publication sealed into the session mapping); when
 * it does not, the run stays on the legacy ledger loop. A run is NEVER
 * served by both loops at once (I-12), and the publication pin means
 * recovery requires exactly the code the run started with (C10.14).
 *
 * Settlement (F02.3): the ledger writeback arms only after the run's first
 * input actually reached its session (the accept receipt — P06) or the agent
 * (the processing receipt) — the quiescence of an agent that never received
 * input is not a terminal projection. A settled run is released,
 * which stops its lease renewal; a settlement that throws retries with
 * bounded backoff and lands in the failure record instead of a swallowed
 * catch.
 */

import type { HarnessBootstrap } from './bootstrap.js';
import { RunExecutionSlot } from './run-execution-slot.js';
import { ExecutionCapacity, ExecutionCapacityExceededError } from '@keeco/agent-runtime';
import {
  AgentRunBridge,
  MissingSessionPersistenceError,
  needsSessionPlugins,
  type AgentRunStartInput,
  type BridgedAgentRun,
  type BridgeApprovals,
  type BridgeToolPreparation,
  type ModelReceiptProjector,
  type SessionPreviewPort
} from './runs.js';
import type {
  PluginLifecycleObserver,
  SessionPluginLifecycleSource
} from './session-plugin-lifecycle.js';
import type { RunLedgerPort } from '@keeco/harness';
import { isRunInputAccepted, isRunInputProcessed } from '@keeco/harness';

export interface RunOrchestratorOptions {
  readonly timing?: import('@keeco/contracts').MonitorTimingSink;
  readonly preparation?: BridgeToolPreparation;
  readonly maxConcurrentRuns?: number;
  readonly onReleased?: (runId: string) => void;
  /** A parked parent has freed a permit, while retaining its writer lease. */
  readonly onCapacityAvailable?: () => void;
  /** Verify explicit executor receipts before projecting successful completion. */
  /** Recheck a plain final reply while the native loop can still continue. */
  readonly restoreBrowserPage?: AgentRunStartInput['restoreBrowserPage'];
  readonly plainReplyContinuation?: AgentRunStartInput['plainReplyContinuation'];
  readonly completionGuard?: (runId: string) => Promise<string | undefined>;
  readonly decisionIdle?: (
    agent: import('@keeco/harness/runtime/agent').Agent,
    runId: string
  ) => Promise<void>;

  readonly executionSlots?: ExecutionCapacity;
  readonly sessionPlugins?: (
    binding: import('@keeco/agent-runtime').ExecutionBinding,
    lifecycle?: PluginLifecycleObserver
  ) =>
    readonly import('@keeco/cordis').Plugin[] | Promise<readonly import('@keeco/cordis').Plugin[]>;
  /** Where a run publishes the standing of its plugins in its session. Absent, nothing is recorded. */
  readonly pluginLifecycle?: SessionPluginLifecycleSource;
  readonly bootstrap: Pick<HarnessBootstrap, 'activeGeneration'>;
  readonly ledger: RunLedgerPort;
  /**
   * P11/V94 (审批继续): durable bridged tool approvals. Passed through to the
   * bridge, which mounts the approval service on the generation; terminal
   * settlement and cancellation converge the run's still-pending asks.
   */
  readonly approvals?: BridgeApprovals;
  /**
   * US06: transient preview publication for held runs' visible text deltas.
   * Optional — a process without a Product Session read side simply does not
   * preview.
   */
  readonly preview?: SessionPreviewPort;
  /** Awaited after the model receipt commit, before its tools may run. */
  readonly committedModel?: ModelReceiptProjector;
}

/**
 * Facts handed to a settlement callback (F03): the holder's IMMUTABLE
 * claim-time writer fence, so the entry's terminal projection can verify
 * the hold before writing (a fenced-out holder must never project a status
 * over the new owner).
 */
export interface SettlementContext {
  readonly writerFence: string;
  readonly controlFailure?: string;
  readonly failureCode?: string;
  readonly failureRetryCount?: number;
}

/**
 * Ledger writeback for one bridged run. Throw to retry (bounded backoff,
 * then observable periodic retries); return only when the run reached a terminal
 * projection or another holder has taken it.
 */
export type RunSettlementCallback = (runId: string, context: SettlementContext) => Promise<void>;

/** What an entry receives for one run: exactly one loop owns it. */
export type RunPathSelection =
  | {
      /** No mounted generation: the legacy ledger loop serves this run. */
      readonly path: 'legacy';
      readonly reason: string;
    }
  | {
      /** The DSH bridge loop serves this run — the legacy driver is NOT started. */
      readonly path: 'bridge';
      readonly run: BridgedAgentRun;
      /** The publication sealed for this run's whole life. */
      readonly publicationId: string;
      readonly generationId: string;
    };

/** Bounded retry/backoff facts for one settlement (F03.2 — no empty catch). */
export interface SettlementFailureRecord {
  readonly error: string;
  readonly attempts: number;
  readonly lastAt: string;
}

const MAX_SETTLEMENT_ATTEMPTS = 5;

interface SettlementWatch {
  readonly run: BridgedAgentRun;
  readonly callback: RunSettlementCallback;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * The single decision point for business entries (I-12 guard): one run, one
 * loop. The bridge is constructed lazily against the ACTIVE generation and
 * rebuilt only after its runs settle — a generation switch with live bridged
 * runs refuses loudly instead of stranding them on dead code. Switching or
 * disposing disposes the old bridge, which detaches its durable-dispatch
 * listener — no `llm/stream` registration outlives its generation (R01.5).
 */
export class AgentRunOrchestrator {
  private closing = false;
  private disposal: Promise<void> | undefined;
  private readonly slots = new Map<string, RunExecutionSlot>();
  private readonly starting = new Map<string, Promise<BridgedAgentRun>>();
  private readonly fallbackCapacity: ExecutionCapacity;
  private bridgeState: { generationId: string; bridge: AgentRunBridge } | null = null;
  /** Runs currently served by the bridge loop, by run id (I-12 audit). */
  private readonly bridged = new Map<string, BridgedAgentRun>();
  /** Settlement callbacks by run id, armed at (or after) first delivery. */
  private readonly settlementCallbacks = new Map<string, RunSettlementCallback>();
  /** Runs whose settlement watcher is armed (F02.3 — post-first-input only). */
  private readonly armedSettlement = new Map<string, SettlementWatch>();
  /** Serialize input handoff with the final settlement commit, never with a
   * running model/tool or the wait for idle. Keys are exact holder objects. */
  private readonly runOperations = new Map<BridgedAgentRun, Promise<void>>();
  private readonly releasing = new Set<BridgedAgentRun>();
  private readonly releaseRetries = new Map<BridgedAgentRun, ReturnType<typeof setTimeout>>();
  private readonly releaseAttempts = new WeakMap<BridgedAgentRun, number>();
  /** Terminal settlement failures, by run id — surfaced, never swallowed. */
  private readonly settlementFailures = new Map<string, SettlementFailureRecord>();

  constructor(private readonly options: RunOrchestratorOptions) {
    this.fallbackCapacity = new ExecutionCapacity(options.maxConcurrentRuns ?? 4);
  }

  canServeBinding(binding: NonNullable<AgentRunStartInput['executionBinding']>): boolean {
    return !!this.options.sessionPlugins || !needsSessionPlugins(binding);
  }

  /**
   * Select the run's path — and, for the bridge path, atomically claim the
   * run and create the agent under the sealed publication pin (F02.1). The
   * legacy path never touches the bridge. When `onSettled` is provided it
   * is registered for the run and armed once a delivered input exists (at
   * claim time for a resumed run, at the first successful deliver()
   * otherwise): the entry then settles the run's terminal status from its
   * durable receipts under the holder's immutable claim-time fence
   * (settlement is receipt-driven — quiescence without receipts is failure,
   * never success).
   */
  async selectOrCreate(
    input: AgentRunStartInput,
    onSettled?: RunSettlementCallback
  ): Promise<RunPathSelection> {
    if (this.closing) throw new Error('run_orchestrator_closed');
    const active = this.ensureBridge();
    if (!active)
      return {
        path: 'legacy',
        reason: 'no harness generation is mounted on this process; the ledger loop serves the run'
      };
    const { generation, bridge } = active;
    // F01.3 — formal persistence mode: a generation that mounts the DSH loop
    // WITHOUT a session-persistence backend is a configuration refusal, not a
    // degraded mode. Bridged runs would lose their session history on every
    // process exit, so admission refuses here — the operator mounts the
    // production backend (or the explicit no-database dev mode keeps runs on
    // the legacy path by not mounting an orchestrator at all).
    if (!generation.hasService('sessionPersistence'))
      throw new MissingSessionPersistenceError(
        generation.id,
        generation.publicationId,
        'bridged runs require a session-persistence backend; refusing admission on a generation without one (F01.3)'
      );
    if (input.ownership.publicationId !== generation.publicationId)
      return {
        path: 'legacy',
        reason: `the run pins publication ${input.ownership.publicationId} but this process runs ${generation.publicationId}`
      };
    const existing = this.bridged.get(input.ownership.runId);
    if (existing?.holdState?.().lost) await this.releaseRun(input.ownership.runId, existing);
    else if (existing) {
      await this.observeSettlement(input.ownership.runId, existing, onSettled);
      return {
        path: 'bridge',
        run: existing,
        publicationId: generation.publicationId,
        generationId: generation.id
      };
    }
    const runId = input.ownership.runId;
    let pending = this.starting.get(runId);
    if (!pending) {
      const capacity = this.options.executionSlots ?? this.fallbackCapacity;
      const release = capacity.tryAcquire();
      if (!release) throw new ExecutionCapacityExceededError();
      const slot = new RunExecutionSlot(
        capacity,
        release,
        this.options.onCapacityAvailable,
        (startedAt) =>
          this.options.timing?.({
            runId,
            phase: 'queue',
            startedAt,
            elapsedMs: Date.now() - startedAt
          })
      );
      this.slots.set(runId, slot);
      pending = bridge
        .start({
          ...input,
          waitForChild: (work, signal) => slot.wait(work, signal),
          ...(this.options.restoreBrowserPage
            ? { restoreBrowserPage: this.options.restoreBrowserPage }
            : {}),
          ...(this.options.plainReplyContinuation
            ? { plainReplyContinuation: this.options.plainReplyContinuation }
            : {})
        })
        .then((run) => {
          this.bridged.set(runId, run);
          return run;
        })
        .catch((error) => {
          slot.dispose();
          this.slots.delete(runId);
          throw error;
        })
        .finally(() => this.starting.delete(runId));
      this.starting.set(runId, pending);
    }
    const run = await pending;
    if (this.closing) throw new Error('run_orchestrator_closed');
    this.bridged.set(input.ownership.runId, run);
    await this.observeSettlement(input.ownership.runId, run, onSettled);
    return {
      path: 'bridge',
      run,
      publicationId: generation.publicationId,
      generationId: generation.id
    };
  }

  private async observeSettlement(
    runId: string,
    run: BridgedAgentRun,
    onSettled?: RunSettlementCallback
  ) {
    if (!onSettled) return;
    await this.handoff(runId, run, async () => {
      this.settlementCallbacks.set(runId, onSettled);
      if (this.armedSettlement.has(runId)) return true;
      // F02.3 arming rule for resumed runs (P05 vocabulary; P06 loop path):
      // bridge.start already reconciled every deliverable input — the
      // unconfirmed ones are now ACCEPTED (their user/message event committed
      // through the handoff), and an accepted-unprocessed row from a crashed
      // holder was re-spliced. The session RECEIVING its first input is the
      // accept receipt (isRunInputAccepted), so any accepted-or-processed
      // input means the loop has real work whose quiescence may settle; a
      // run whose session never received input must not settle on idle
      // alone (P06: Session 接收首输入前不得仅凭 idle 结算). A fresh run
      // with no such input stays unarmed until its first deliver.
      const inputs = await this.options.ledger.loadRunInputs(runId);
      if (inputs.some((row) => isRunInputAccepted(row) || isRunInputProcessed(row)))
        this.armSettlement(runId, run, onSettled);
      return true;
    });
  }

  /**
   * Deliver one run input under a durable identity — exactly once (R01.3).
   * The input persists before delivery; replay after a crash or duplicate
   * submission does not re-trigger external calls. The first successful
   * delivery arms the settlement watcher (F02.3). False means this
   * orchestrator no longer carries the run, or its holder lost the writer
   * lease — the persisted input waits for the next holder's claim-time
   * reconcile.
   */
  async deliver(
    runId: string,
    inputId: string,
    text: string,
    mode: 'followup' | 'steer' = 'followup'
  ): Promise<boolean> {
    const run = this.bridged.get(runId);
    if (!run) return false;
    return this.handoff(runId, run, async () => {
      const bridge = this.ensureBridge()?.bridge;
      if (!bridge) return false;
      const status = await bridge.deliver(run, inputId, text, mode);
      if (status === 'blocked-lost') return false;
      const callback = this.settlementCallbacks.get(runId);
      if (callback) this.armSettlement(runId, run, callback);
      return true;
    });
  }

  private async handoff(runId: string, run: BridgedAgentRun, work: () => Promise<boolean>) {
    let release = false;
    try {
      return await this.withRunOperation(run, async () => {
        if (this.closing || this.bridged.get(runId) !== run || this.releasing.has(run))
          return false;
        let delivered = false;
        try {
          delivered = await work();
          return delivered;
        } finally {
          // Without a watcher, a failed handoff leaves a renewing writer invisible
          // to adoption. Close admission here, then dispose outside the queue.
          if (
            !delivered &&
            this.settlementCallbacks.has(runId) &&
            !this.armedSettlement.has(runId) &&
            !this.releasing.has(run)
          ) {
            this.releasing.add(run);
            release = true;
          }
        }
      });
    } finally {
      if (release) await this.releaseRun(runId, run);
    }
  }

  private async withRunOperation<T>(run: BridgedAgentRun, work: () => Promise<T>): Promise<T> {
    const previous = this.runOperations.get(run) ?? Promise.resolve();
    const operation = previous.then(work);
    const tail = operation.then(
      () => undefined,
      () => undefined
    );
    this.runOperations.set(run, tail);
    try {
      return await operation;
    } finally {
      if (this.runOperations.get(run) === tail) this.runOperations.delete(run);
    }
  }

  private clearSettlement(runId: string): void {
    const watch = this.armedSettlement.get(runId);
    if (watch?.timer) clearTimeout(watch.timer);
    this.armedSettlement.delete(runId);
  }

  private currentWatch(runId: string, watch: SettlementWatch): boolean {
    return (
      !this.closing &&
      this.armedSettlement.get(runId) === watch &&
      this.bridged.get(runId) === watch.run &&
      !this.releasing.has(watch.run)
    );
  }

  /**
   * B08/F02.3 writeback watcher: armed only after a delivered input exists,
   * it fires when the bridged agent reaches quiescence (its loop settled —
   * success, failure, or cancellation) and hands the entry the settlement
   * with the holder's immutable fence. The callback's failures retry with bounded backoff, then settle as failed.
   * Only a store that cannot commit a terminal result keeps retrying; lost
   * writers release immediately for the recovery router.
   */
  private armSettlement(
    runId: string,
    run: BridgedAgentRun,
    callback: RunSettlementCallback
  ): void {
    if (this.closing || this.bridged.get(runId) !== run || this.releasing.has(run)) return;
    const previous = this.armedSettlement.get(runId);
    if (previous) return;
    this.clearSettlement(runId);
    const watch: SettlementWatch = { run, callback, attempts: 0 };
    this.armedSettlement.set(runId, watch);
    void this.settle(runId, watch);
  }

  private async settle(runId: string, armed: SettlementWatch): Promise<void> {
    if (!this.currentWatch(runId, armed)) return;
    try {
      // A retry must also retry flush/processing acknowledgements. New input
      // may have arrived while a prior settlement attempt backed off.
      while (this.currentWatch(runId, armed)) {
        const seq = armed.run.agent.session.seq;
        await armed.run.whenIdle();
        if (!this.currentWatch(runId, armed)) return;
        if (armed.run.holdState?.().lost) {
          await this.releaseRun(runId, armed.run);
          return;
        }
        const settled = await this.withRunOperation(armed.run, async () => {
          if (!this.currentWatch(runId, armed)) return true;
          if (armed.run.agent.status !== 'idle' || armed.run.agent.session.seq !== seq)
            return false;
          // F03: the immutable claim-time fence — settlement verifies the hold
          // before projecting any terminal status (writer-lost blocks).
          await this.options.decisionIdle?.(armed.run.agent, runId);
          const end = armed.run.agent.session
            .workingEvents()
            .findLast(
              (event) =>
                event.type === 'turn/end' &&
                ['completed', 'error', 'blocked', 'max-tokens'].includes(event.data.reason.kind)
            );
          const completionFailure = await this.options.completionGuard?.(runId);
          if (!this.currentWatch(runId, armed)) return true;
          if (armed.run.agent.status !== 'idle' || armed.run.agent.session.seq !== seq)
            return false;
          await armed.callback(runId, {
            writerFence: armed.run.ownership.writerFence,
            ...(end?.type === 'turn/end' && end.data.reason.kind === 'error'
              ? {
                  controlFailure: end.data.reason.error.message,
                  ...(end.data.reason.error.code === 'UNKNOWN'
                    ? {}
                    : { failureCode: end.data.reason.error.code }),
                  ...(end.data.reason.error.retryCount === undefined
                    ? {}
                    : { failureRetryCount: end.data.reason.error.retryCount })
                }
              : end?.type === 'turn/end' && end.data.reason.kind === 'max-tokens'
                ? { controlFailure: 'provider_truncated', failureCode: 'provider_truncated' }
                : end?.type === 'turn/end' && end.data.reason.kind === 'blocked'
                  ? { controlFailure: end.data.reason.reason ?? 'execution_blocked' }
                  : completionFailure
                    ? { controlFailure: completionFailure }
                    : {})
          });
          if (this.currentWatch(runId, armed)) this.releasing.add(armed.run);
          return true;
        });
        if (settled) break;
      }
    } catch (error) {
      if (!this.currentWatch(runId, armed)) return;
      if ((error as { code?: unknown })?.code === 'writer-lost') {
        await this.releaseRun(runId, armed.run).catch((failure: unknown) => {
          this.recordSettlementFailure(runId, failure, armed.attempts);
        });
        return;
      }
      armed.attempts++;
      if (armed.attempts >= MAX_SETTLEMENT_ATTEMPTS) {
        this.recordSettlementFailure(runId, error, armed.attempts);
        if (
          await this.options.ledger
            .failUnrecoverableRun?.(
              armed.run.ownership,
              `settlement_unavailable: ${error instanceof Error ? error.message : String(error)}`
            )
            .catch((failure: unknown) => {
              this.recordSettlementFailure(runId, failure, armed.attempts);
              return false;
            })
        ) {
          await this.releaseRun(runId, armed.run).catch((failure: unknown) => {
            this.recordSettlementFailure(runId, failure, armed.attempts);
          });
          return;
        }
      }
      // Keep the same fenced watcher alive after the fast retry window. Storage
      // recovery must not require input redelivery or rerunning model/tool work.
      const delayMs =
        armed.attempts >= MAX_SETTLEMENT_ATTEMPTS ? 30_000 : 500 * 2 ** (armed.attempts - 1);
      armed.timer = setTimeout(() => {
        delete armed.timer;
        void this.settle(runId, armed);
      }, delayMs);
      armed.timer.unref?.();
      return;
    }
    // A released/replaced holder's watcher cannot clean up its successor.
    if (this.armedSettlement.get(runId) !== armed || this.bridged.get(runId) !== armed.run) return;
    this.clearSettlement(runId);
    this.settlementCallbacks.delete(runId);
    this.settlementFailures.delete(runId);
    // P11/V94: the callback returned — the run reached a terminal projection
    // (or another holder took it), so its still-pending asks can never apply.
    await this.convergePendingApprovals(runId);
    // F03: release stops the renew timer — a settled run never renews its
    // lease forever. A failed release is recorded, not swallowed.
    await this.releaseRun(runId, armed.run).catch((error: unknown) => {
      this.recordSettlementFailure(runId, error, 0);
    });
  }

  private recordSettlementFailure(runId: string, error: unknown, attempts: number): void {
    this.settlementFailures.set(runId, {
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      attempts,
      lastAt: new Date().toISOString()
    });
  }

  /** Settlement failures surfaced for diagnostics and tests (F03.2). */
  settlementDiagnostics(): ReadonlyMap<string, SettlementFailureRecord> {
    return new Map(this.settlementFailures);
  }

  retryModel(
    runId: string,
    attemptId: string,
    binding: NonNullable<AgentRunStartInput['executionBinding']>
  ): boolean {
    const run = this.bridged.get(runId);
    return !!run && !this.releasing.has(run) && run.retryModel?.(attemptId, binding) === true;
  }

  /**
   * User-visible cancellation of a bridged run (P11/V94): the run row is
   * already terminal (the ledger's cancelRun flipped it), so the loop's side
   * must converge — cancel the agent, wait for quiescence, then release the
   * local bookkeeping so the entry callbacks stop watching a run that can
   * never settle (settleBridgedRun refuses non-running rows). When the run
   * lives in ANOTHER process, its lease heartbeat observes the durable cancel
   * and aborts current work while preserving receipt writes during drain. False means
   * this orchestrator does not carry the run.
   */
  async cancelBridgedRun(runId: string): Promise<boolean> {
    const run = this.bridged.get(runId);
    if (!run) return false;
    this.releasing.add(run);
    this.clearSettlement(runId);
    run.cancel();
    try {
      await run.whenIdle();
    } catch {
      // Quiescence is the convergence barrier, not a success signal — a
      // rejected whenIdle still means the loop stopped.
    }
    await this.releaseRun(runId, run);
    await this.convergePendingApprovals(runId);
    return true;
  }

  /**
   * P11/V94 terminal convergence: flip the run's still-pending approval rows
   * to cancelled — a terminal run's asks can never apply. Best-effort beside
   * the authoritative terminal write: a failure here leaves the rows bounded
   * by their durable deadline (expires_at), which converges them without
   * this call, so it is recorded nowhere.
   */
  private async convergePendingApprovals(runId: string): Promise<void> {
    if (!this.options.approvals) return;
    await this.options.approvals.port.cancelPendingApprovals(runId).catch(() => {
      // The durable deadline is the upper bound; this flip is an
      // optimization for prompt surface convergence.
    });
  }

  /** Release a bridged run's loop; the ledger keeps its durable history. */
  async release(runId: string): Promise<void> {
    const run = this.bridged.get(runId);
    if (!run) return;
    await this.releaseRun(runId, run);
  }

  private async releaseRun(runId: string, run: BridgedAgentRun): Promise<void> {
    if (this.bridged.get(runId) !== run) return;
    this.releasing.add(run);
    this.clearSettlement(runId);
    try {
      await this.withRunOperation(run, async () => {
        if (this.bridged.get(runId) !== run) return;
        this.settlementCallbacks.delete(runId);
        await run.dispose();
        this.forget(runId, run);
      });
    } catch (error) {
      const attempts = (this.releaseAttempts.get(run) ?? 0) + 1;
      this.releaseAttempts.set(run, attempts);
      // The writer lease still protects the run; the bridge keeps the handle for its own disposal.
      if (attempts >= MAX_SETTLEMENT_ATTEMPTS && this.bridged.get(runId) === run)
        this.forget(runId, run);
      // Retry only disposal: no input, model, tool or settlement is replayed.
      if (!this.closing && this.bridged.get(runId) === run && !this.releaseRetries.has(run)) {
        const retry = setTimeout(() => {
          this.releaseRetries.delete(run);
          void this.releaseRun(runId, run).catch((failure: unknown) => {
            this.recordSettlementFailure(runId, failure, this.releaseAttempts.get(run) ?? 0);
          });
        }, 1000);
        retry.unref?.();
        this.releaseRetries.set(run, retry);
      }
      throw error;
    }
  }

  private forget(runId: string, run: BridgedAgentRun): void {
    const retry = this.releaseRetries.get(run);
    if (retry) clearTimeout(retry);
    this.releaseRetries.delete(run);
    this.bridged.delete(runId);
    this.slots.get(runId)?.dispose();
    this.slots.delete(runId);
    this.releasing.delete(run);
    this.options.onReleased?.(runId);
  }

  /** I-12 audit view: which runs this process advances on the bridge loop. */
  bridgedRunIds(): readonly string[] {
    return [...this.bridged.keys()];
  }

  async dispose(): Promise<void> {
    this.closing = true;
    for (const retry of this.releaseRetries.values()) clearTimeout(retry);
    this.releaseRetries.clear();
    for (const runId of this.armedSettlement.keys()) this.clearSettlement(runId);
    this.settlementCallbacks.clear();
    return (this.disposal ??= this.disposePass().finally(() => {
      this.disposal = undefined;
    }));
  }

  private async disposePass(): Promise<void> {
    await Promise.allSettled([...this.starting.values()]);
    const failures: unknown[] = [];
    for (const [runId, run] of [...this.bridged]) {
      try {
        await this.releaseRun(runId, run);
      } catch (error) {
        failures.push(error);
      }
    }
    this.armedSettlement.clear();
    this.settlementCallbacks.clear();
    // R01.5: disposing the runs is not enough — the generation's bridge owns
    // the durable-dispatch listener; it detaches here, not at process exit.
    if (this.bridgeState) {
      try {
        await this.bridgeState.bridge.dispose();
        this.bridgeState = null;
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'run orchestrator disposal failed');
  }

  /**
   * The bridge for the ACTIVE generation, rebuilt only when the generation
   * changed AND no bridged runs remain — a switch under live runs refuses
   * (they must drain first; the switch protocol owns that, §10.4). The
   * replaced bridge is disposed so its dispatch listener never leaks across
   * generations (R01.5).
   */
  private ensureBridge(): {
    generation: import('@keeco/harness').HarnessGeneration;
    bridge: AgentRunBridge;
  } | null {
    const generation = this.options.bootstrap.activeGeneration;
    if (!generation) return null;
    if (this.bridgeState?.generationId === generation.id)
      return { generation, bridge: this.bridgeState.bridge };
    if (this.bridged.size > 0 || this.starting.size > 0)
      throw new Error(
        `harness generation switched to ${generation.id} while ${this.bridged.size} bridged runs remain; drain them before switching loops (I-07/I-12)`
      );
    const previous = this.bridgeState;
    this.bridgeState = {
      generationId: generation.id,
      bridge: new AgentRunBridge(
        generation,
        this.options.ledger,
        this.options.approvals,
        this.options.preview,
        this.options.sessionPlugins,
        this.options.preparation,
        this.options.committedModel,
        this.options.pluginLifecycle,
        this.options.timing
      )
    };
    // Detach the previous generation's dispatch listener eagerly; its
    // failure must not block the new bridge (it surfaces via diagnostics).
    void previous?.bridge.dispose().catch(() => {});
    return { generation, bridge: this.bridgeState.bridge };
  }
}
