export interface HarnessTiming {
  readonly name: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
}

type Listener = (timing: HarnessTiming) => unknown;
const listeners = new Set<Listener>();

export function observeHarnessTimings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function startHarnessTiming(name: string): (() => void) | undefined {
  if (!listeners.size) return;
  const active = [...listeners];
  const startedAt = performance.now();
  return () => {
    const timing = Object.freeze({ name, startedAt, elapsedMs: performance.now() - startedAt });
    for (const listener of active) {
      if (!listeners.has(listener)) continue;
      try {
        const result = listener(timing);
        if (result instanceof Promise) void result.catch(() => {});
      } catch {
        // Diagnostics cannot change the dispatch or its receipt.
      }
    }
  };
}
