interface AdaptiveState<TData> {
  lastDataCount: number;
  lastErrorCount: number;
  lastStatus: string;
  lastData: TData | undefined;
  delayMs: number;
}

export interface AdaptiveRefetchOptions<TData> {
  activeMs: number;
  maxMs: number;
  isActive?: (data: TData | undefined) => boolean;
  /** Optional structural comparison override when volatile metadata (e.g. heartbeats) updates. */
  isEqual?: (prev: TData | undefined, next: TData | undefined) => boolean;
  /** Stop polling immediately when an error is non-retryable (e.g. 401/403/404/410). */
  shouldRetryError?: (error: unknown) => boolean;
  /** Back off repeated initial errors even before the first successful payload arrives. */
  backOffInitialError?: boolean;
}

/**
 * Dynamic TanStack Query `refetchInterval` callback that polls at `activeMs`
 * while work is active or data is changing (under structural sharing), backs
 * off exponentially up to `maxMs` when repeated polls return identical results
 * or retryable errors, and stops when `shouldRetryError` rejects a permanent error.
 */
export function adaptiveRefetchInterval<TData = unknown>(options: AdaptiveRefetchOptions<TData>) {
  const {
    activeMs,
    maxMs,
    isActive,
    isEqual,
    shouldRetryError,
    backOffInitialError = false
  } = options;
  const states = new WeakMap<object, AdaptiveState<TData>>();
  return (query: {
    state: {
      data: TData | undefined;
      error?: unknown;
      dataUpdatedAt: number;
      errorUpdatedAt: number;
      dataUpdateCount?: number;
      errorUpdateCount?: number;
      status: string;
    };
  }): number | false => {
    const data = query.state.data;
    const status = query.state.status;
    if (status === 'error' && shouldRetryError && !shouldRetryError(query.state.error)) {
      return false;
    }
    const dataCount = query.state.dataUpdateCount ?? query.state.dataUpdatedAt;
    const errorCount = query.state.errorUpdateCount ?? query.state.errorUpdatedAt;
    const activeNow = status === 'success' && Boolean(isActive?.(data));
    const entry = states.get(query);
    if (!entry) {
      states.set(query, {
        lastDataCount: dataCount,
        lastErrorCount: errorCount,
        lastStatus: status,
        lastData: data,
        delayMs: activeMs
      });
      return activeMs;
    }
    if (activeNow) {
      entry.lastDataCount = dataCount;
      entry.lastErrorCount = errorCount;
      entry.lastStatus = status;
      entry.lastData = data;
      entry.delayMs = activeMs;
      return activeMs;
    }
    if (dataCount === entry.lastDataCount && errorCount === entry.lastErrorCount) {
      return entry.delayMs;
    }
    const unchanged =
      data === entry.lastData ||
      (isEqual !== undefined &&
        entry.lastData !== undefined &&
        data !== undefined &&
        isEqual(entry.lastData, data));
    if (status === 'success' && (!unchanged || entry.lastStatus === 'error')) {
      entry.delayMs = activeMs;
    } else if (data !== undefined || (backOffInitialError && status === 'error')) {
      entry.delayMs = Math.min(maxMs, entry.delayMs * 2);
    }
    entry.lastDataCount = dataCount;
    entry.lastErrorCount = errorCount;
    entry.lastStatus = status;
    entry.lastData = data;
    return entry.delayMs;
  };
}
