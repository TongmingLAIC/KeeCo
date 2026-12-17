import type { ExecutionCapacity } from '@keeco/agent-runtime';

/** A writer lease protects history; this separate permit budgets active work.
 * Only an exclusive, durably recorded child-plan call may park its permit. */
export class RunExecutionSlot {
  private readonly closed = new AbortController();
  private waiting = false;
  constructor(
    private readonly capacity: ExecutionCapacity,
    private release?: () => void,
    private readonly onPark?: () => void,
    private readonly onResume?: (startedAt: number) => void
  ) {}

  async wait<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const live = AbortSignal.any([signal, this.closed.signal]);
    live.throwIfAborted();
    if (this.waiting || !this.release) throw new Error('run_slot_wait_conflict');
    this.waiting = true;
    this.release();
    this.release = undefined;
    try {
      try {
        this.onPark?.();
      } catch {
        // A best-effort scheduler hint cannot fail the admitted tool. Periodic
        // convergence remains the fallback when a host cannot accept the hint.
      }
      return await work();
    } finally {
      // Both success and error must re-enter the lane before the loop advances.
      // Aborted holders only drain; they must never acquire a replacement slot.
      try {
        const startedAt = Date.now();
        const release = await this.capacity.acquire(live);
        if (live.aborted) {
          release();
          live.throwIfAborted();
        }
        this.release = release;
        this.onResume?.(startedAt);
      } finally {
        this.waiting = false;
      }
    }
  }

  dispose(): void {
    this.closed.abort(new Error('run_slot_released'));
    this.release?.();
    this.release = undefined;
  }
}
