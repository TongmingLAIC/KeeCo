/** A wake starts a finite series of reads. A hit resets the idle budget. */
export function createInteractionPoll(
  delays: readonly number[],
  read: (signal: AbortSignal) => Promise<boolean>
) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let disposed = false;
  let misses = 0;
  const hidden = () => document.hidden || document.visibilityState === 'hidden';
  const run = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (disposed) return;
    if (controller || hidden()) {
      pending = true;
      return;
    }
    pending = false;
    controller = new AbortController();
    const hit = await read(controller.signal).catch(() => false);
    controller = undefined;
    if (disposed || hidden()) return;
    if (pending) {
      void run();
      return;
    }
    misses = hit ? 0 : misses + 1;
    const delay = delays[misses];
    if (delay !== undefined) timer = setTimeout(run, delay);
  };
  const wake = () => {
    misses = 0;
    void run();
  };
  const visibility = () => {
    if (hidden()) {
      pending ||= timer !== undefined || !!controller;
      clearTimeout(timer);
      timer = undefined;
      controller?.abort();
    } else if (pending) wake();
  };
  document.addEventListener('visibilitychange', visibility);
  return {
    wake,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', visibility);
    }
  };
}
