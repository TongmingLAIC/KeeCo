import { AsyncLocalStorage } from 'node:async_hooks';

/** Background discovery only. Execution authorization and explicit tick calls
 * remain synchronous with their original caller, never cached by this timer.
 * A scan whose host reports `false` (nothing installed or nothing to prepare)
 * counts as idle; three idle scans settle the timer to a 5s discovery tick.
 * Any active scan, wake(), or failure returns immediately to the <=1s ladder. */
export class ResourcePreparationPoller {
  private static readonly idleIntervalMs = 5000;
  private static readonly activeCapMs = 1000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private started = false;
  private running = false;
  private wakeRequested = false;
  private delay = 100;
  private idleTicks = 0;
  private runInHostContext = AsyncLocalStorage.snapshot();
  constructor(private readonly work: () => Promise<boolean | void>) {}
  start() {
    if (this.started || this.closed) return;
    // A request can wake discovery, but its SQLite guards must not outlive the request.
    this.runInHostContext = AsyncLocalStorage.snapshot();
    this.started = true;
    void this.runInHostContext(() => this.run());
  }
  wake() {
    if (this.closed || !this.started) return;
    this.idleTicks = 0;
    this.delay = 100;
    if (this.running) {
      this.wakeRequested = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    void this.runInHostContext(() => this.run());
  }
  private async run() {
    this.running = true;
    this.timer = undefined;
    let idle = false;
    try {
      idle = (await this.work()) === false;
    } catch {
      /* original host records preparation failure */
    } finally {
      this.running = false;
    }
    if (this.closed) return;
    if (this.wakeRequested) {
      this.wakeRequested = false;
      this.idleTicks = 0;
      this.delay = 100;
    } else if (idle) {
      this.idleTicks += 1;
    } else {
      this.idleTicks = 0;
    }
    const slow = this.idleTicks >= 3;
    // Active scans and failures stay on the <=1s fast ladder instead of inheriting 5s.
    const next = slow
      ? ResourcePreparationPoller.idleIntervalMs
      : Math.min(ResourcePreparationPoller.activeCapMs, this.delay);
    this.timer = this.runInHostContext(() =>
      setTimeout(() => void this.runInHostContext(() => this.run()), next)
    );
    this.timer.unref();
    this.delay = slow
      ? ResourcePreparationPoller.idleIntervalMs
      : Math.min(ResourcePreparationPoller.activeCapMs, next * 2);
  }
  dispose() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

/** Serialize discovery and explicit verification without letting a background failure settle tick(). */
export class ResourcePreparationWork {
  private flight: { result: Promise<boolean>; verifyLive: boolean } | undefined;

  constructor(
    private readonly work: (verifyLive: boolean) => Promise<boolean>,
    private readonly isClosed: () => boolean
  ) {}

  async run(verifyLive: boolean): Promise<boolean> {
    if (this.isClosed()) return false;
    if (!this.flight) {
      const result = this.work(verifyLive).finally(() => {
        this.flight = undefined;
      });
      this.flight = { result, verifyLive };
      return result;
    }
    if (!verifyLive || this.flight.verifyLive) return this.flight.result;
    // The poller handles its own failure. An explicit caller still needs a fresh pass.
    await this.flight.result.catch(() => undefined);
    return this.run(true);
  }

  async wait(): Promise<void> {
    await this.flight?.result;
  }
}
