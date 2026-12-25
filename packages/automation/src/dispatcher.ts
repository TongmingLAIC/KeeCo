import type { AutomationStore } from './store-port.js';
import type { AutomationRun, AutomationWork } from './types.js';

/** A business refusal is terminal; transport/storage failures are recoverable. */
export class AutomationAdmissionRefused extends Error {
  constructor(
    readonly code: string,
    readonly skipped = false
  ) {
    super(code);
  }
}
/**
 * 2026-11 automation design: what a composition-level notify sink receives
 * once a run settles. `input` is the frozen occurrence definition, so the
 * owner-facing copy never reads a definition that was edited mid-run.
 */
export interface AutomationRunSettled {
  input: AutomationWork['input'];
  run: Pick<AutomationRun, 'id' | 'taskId' | 'tenantId' | 'ownerUserId' | 'scheduledAt'> & {
    taskName?: AutomationRun['taskName'];
  };
  status: 'succeeded' | 'failed';
  reason: string | null;
}
export interface AutomationExecutionPort {
  /** Resolve the owner and published closure. This must not admit execution. */
  prepare(work: AutomationWork): Promise<Record<string, unknown>>;
  /** Stable occurrence key lookup, including after an admission response is lost. */
  find(work: AutomationWork): Promise<string | null>;
  /** Idempotent admission under run.id; revalidate owner/grants and the frozen closure. */
  start(work: AutomationWork, prepared: Record<string, unknown>): Promise<string>;
  /** Read the execution authority, never infer success from a successful admission. */
  outcome(work: AutomationWork): Promise<{
    status: 'running' | 'succeeded' | 'failed';
    reason?: string;
  } | null>;
  /**
   * B08: best-effort cancellation of an admitted occurrence's native Run
   * (pause/delete propagation into in-flight executions). Optional — a port
   * with no reachable execution authority omits it and the host reports the
   * gap honestly instead of pretending the execution stopped. 'missing' means
   * no native Run exists to cancel; 'terminal' settles as a finished run.
   */
  cancel?(run: AutomationRun): Promise<'canceling' | 'canceled' | 'missing' | 'terminal'>;
}

export class AutomationDispatcher {
  private closing = false;
  private pass: Promise<void> | null = null;
  private closed: Promise<void> | null = null;
  private lastPassActive = false;
  constructor(
    private readonly store: AutomationStore,
    private readonly execution: AutomationExecutionPort,
    private readonly options: {
      batchSize?: number;
      retryMs?: number;
      pollMs?: number;
      onRunSettled?: (settled: AutomationRunSettled) => void | Promise<void>;
    } = {}
  ) {
    for (const [value, max] of [
      [options.batchSize ?? 25, 200],
      [options.retryMs ?? 10_000, 86_400_000],
      [options.pollMs ?? 2000, 86_400_000]
    ]) {
      if (!Number.isInteger(value) || value! < 1 || value! > max!)
        throw new Error('Invalid automation dispatcher limits');
    }
  }
  get hadActivity(): boolean {
    return this.lastPassActive;
  }
  runOnce(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Automation dispatcher is closed'));
    if (this.pass) return this.pass;
    this.pass = this.dispatch().finally(() => {
      this.pass = null;
    });
    return this.pass;
  }
  close(): Promise<void> {
    this.closing = true;
    this.closed ??= (this.pass ?? Promise.resolve()).then(
      () => {},
      () => {}
    );
    return this.closed;
  }
  private async dispatch(): Promise<void> {
    const batch = this.options.batchSize ?? 25;
    const materialized = await this.store.materializeDue(batch);
    const errors: unknown[] = [];
    let claimed = 0;
    try {
      for (let index = 0; index < batch && !this.closing; index++) {
        const work = await this.store.claim();
        if (!work) break;
        claimed += 1;
        try {
          await this.process(work);
        } catch (error) {
          try {
            await this.store.release(work, this.options.retryMs ?? 10_000);
          } catch (releaseError) {
            errors.push(releaseError);
          }
          errors.push(error);
        }
      }
    } finally {
      this.lastPassActive = materialized > 0 || claimed > 0;
    }
    if (errors.length)
      throw new AggregateError(errors, 'Automation work remains recoverable after failures');
  }
  private async process(work: AutomationWork): Promise<void> {
    const stopped = work.run.reason === 'task_paused' || work.run.reason === 'task_deleted';
    if (work.run.status === 'running') {
      // An admission recovered after the stop missed the original cancellation pass.
      if (stopped && this.execution.cancel) {
        const result = await this.execution.cancel(work.run);
        if (result === 'canceling' || result === 'canceled') {
          await this.store.finish(work, 'failed', work.run.reason);
          return;
        }
      }
      const outcome = await this.execution.outcome(work);
      if (!outcome || outcome.status === 'running') {
        await this.store.release(work, this.options.pollMs ?? 2000);
      } else if (await this.store.finish(work, outcome.status, outcome.reason ?? null)) {
        await this.notifySettled(work, outcome.status, outcome.reason ?? null);
      }
      return;
    }
    // Lookup precedes authority resolution: recovering the receipt of a previously
    // admitted execution must not replace it with a changed current publication.
    const found = await this.execution.find(work);
    if (found) {
      if (!work.prepared) throw new Error('Execution exists without a durable automation handoff');
      await this.store.started(work, found);
      return;
    }
    if (stopped) {
      await this.store.finish(work, 'skipped', work.run.reason);
      return;
    }
    try {
      const prepared = work.prepared ?? (await this.execution.prepare(work));
      if (!(await this.store.savePrepared(work, prepared))) return;
      const executionId = await this.execution.start(work, prepared);
      await this.store.started(work, executionId);
    } catch (error) {
      if (!(error instanceof AutomationAdmissionRefused)) throw error;
      const settled = await this.store.finish(
        work,
        error.skipped ? 'skipped' : 'failed',
        error.code
      );
      if (settled && !error.skipped) await this.notifySettled(work, 'failed', error.code);
    }
  }
  /** Best-effort after the durable outcome: a notify failure never fails the run. */
  private async notifySettled(
    work: AutomationWork,
    status: 'succeeded' | 'failed',
    reason: string | null
  ): Promise<void> {
    if (!work.input.notifyOnCompletion || !this.options.onRunSettled) return;
    try {
      await this.options.onRunSettled({
        input: work.input,
        run: {
          id: work.run.id,
          taskId: work.run.taskId,
          tenantId: work.run.tenantId,
          ownerUserId: work.run.ownerUserId,
          scheduledAt: work.run.scheduledAt,
          ...(work.run.taskName ? { taskName: work.run.taskName } : {})
        },
        status,
        reason
      });
    } catch {
      /* Same discipline as the outcome write: the settlement stands. */
    }
  }
}
