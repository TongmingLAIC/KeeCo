/** The next interval starts after completion. A missing interval means resume only. */
export function pollWhileVisible(
  check: (signal: AbortSignal) => Promise<void> | void,
  interval?: number,
  immediate = false
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let running = false;
  const schedule = () => {
    if (interval && !signal.aborted && document.visibilityState !== 'hidden')
      timer = window.setTimeout(run, interval);
  };
  async function run() {
    window.clearTimeout(timer);
    if (running || signal.aborted || document.visibilityState === 'hidden') return;
    running = true;
    try {
      const pending = check(signal);
      if (pending) await pending;
    } finally {
      running = false;
      schedule();
    }
  }
  window.addEventListener('focus', run, { signal });
  document.addEventListener('visibilitychange', run, { signal });
  if (immediate) void run();
  else schedule();
  const stop = () => {
    controller.abort();
    window.clearTimeout(timer);
  };
  return Object.assign(stop, { refresh: run });
}
