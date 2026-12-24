export interface MemoryAdmissionContext<T> {
  getStore(): T | undefined;
  run<R>(value: T, work: () => R): R;
}

/**
 * Admission gate for a domain service hosted by an official Cordis plugin.
 * close() stops new calls; drain() resolves only after calls that already
 * passed the gate have settled. A call that re-enters the same service on
 * the same async chain (snapshot from update, query from graph) stays on
 * the outer admission: shutdown must not reject work the gate already let in.
 */
export class PortableCallGate {
  private closedFlag = false;
  private active = 0;
  private readonly idle: Array<() => void> = [];
  constructor(private readonly admitted: MemoryAdmissionContext<PortableCallGate>) {}

  close(): void {
    this.closedFlag = true;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  async drain(): Promise<void> {
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      this.idle.push(resolve);
    });
  }

  /**
   * Admit one call. The closed check and the counter bump are synchronous,
   * before any await, so close() cannot slip between them. Re-entrant calls
   * on this gate skip both.
   */
  run<T>(closed: () => Error, work: () => Promise<T>): Promise<T> {
    if (this.admitted.getStore() === this) return work();
    if (this.closedFlag) return Promise.reject(closed());
    this.active += 1;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      this.active -= 1;
      if (this.active === 0) {
        const waiters = this.idle.splice(0);
        for (const resolve of waiters) resolve();
      }
    };
    try {
      const pending = this.admitted.run(this, work);
      return Promise.resolve(pending).then(
        (value) => {
          finish();
          return value;
        },
        (error: unknown) => {
          finish();
          throw error;
        }
      );
    } catch (error) {
      finish();
      throw error;
    }
  }
}
