/** The capability owns verdicts and checkpoints. Only unresolved items enter a repair request. */
export async function reviewBatches<T>(options: {
  items: readonly T[];
  signal: AbortSignal;
  windowMs(repair: boolean): number;
  size(): number;
  shrink(size: number): Promise<void>;
  canSplit(error: unknown): boolean;
  review(batch: T[], signal: AbortSignal, repair: boolean, deadline: number): Promise<readonly T[]>;
  incomplete: string;
}) {
  const { items, signal } = options;
  const queue: { batch: T[]; repair: boolean }[] = [];
  for (let i = 0; i < items.length; i += options.size())
    queue.push({ batch: items.slice(i, i + options.size()), repair: false });
  let stopped = false;
  const worker = async () => {
    while (queue.length && !stopped) {
      signal.throwIfAborted();
      const { batch, repair } = queue.shift()!;
      if (batch.length > options.size())
        queue.unshift({ batch: batch.splice(options.size()), repair });
      const timeout = new AbortController();
      const windowMs = options.windowMs(repair);
      const deadline = performance.now() + windowMs;
      const timer = setTimeout(
        () => timeout.abort(new DOMException('Review window exceeded', 'TimeoutError')),
        windowMs
      );
      timer.unref();
      try {
        const missing = await options.review(
          batch,
          AbortSignal.any([signal, timeout.signal]),
          repair,
          deadline
        );
        if (!missing.length) continue;
        if (repair) throw new Error(options.incomplete);
        queue.unshift({ batch: [...missing], repair: true });
      } catch (error) {
        if (
          signal.aborted ||
          repair ||
          batch.length < 2 ||
          (!timeout.signal.aborted && !options.canSplit(error))
        ) {
          stopped = true;
          throw error;
        }
        const middle = Math.ceil(batch.length / 2);
        if (middle < options.size()) await options.shrink(middle);
        queue.unshift(
          { batch: batch.slice(0, middle), repair: true },
          { batch: batch.slice(middle), repair: true }
        );
      } finally {
        clearTimeout(timer);
      }
    }
  };
  const completed = await Promise.allSettled(
    Array.from({ length: Math.min(3, queue.length) }, worker)
  );
  const failure = completed.find((item) => item.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

/** Parallel checks must have their own evidence. Settle both before the caller closes the lease. */
export async function reviewPair(options: {
  independent: boolean;
  primary(): Promise<void>;
  secondary(): Promise<void>;
  rejected(): boolean;
}) {
  if (!options.independent) {
    await options.primary();
    if (!options.rejected()) await options.secondary();
    return;
  }
  const [primary, secondary] = await Promise.allSettled([options.primary(), options.secondary()]);
  if (primary.status === 'rejected') throw primary.reason;
  if (!options.rejected() && secondary.status === 'rejected') throw secondary.reason;
}
