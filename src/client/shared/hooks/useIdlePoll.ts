import { useEffect, useRef } from 'react';

export interface PollSignal {
  subscribe(listener: () => void): () => void;
  notify(): void;
}

/**
 * Coordinates local mutation wake-ups for backed-off pollers, optionally
 * forwarding across same-origin tabs via BroadcastChannel.
 */
export function createPollSignal(options?: { channelName?: string }): PollSignal {
  const listeners = new Set<() => void>();
  const channelName = options?.channelName;
  let sharedChannel: BroadcastChannel | undefined;

  const emitLocal = () => {
    for (const listener of [...listeners]) listener();
  };

  const ensureChannel = () => {
    if (!channelName || sharedChannel || typeof BroadcastChannel !== 'function') return;
    try {
      const channel = new BroadcastChannel(channelName);
      channel.onmessage = (event) => {
        if (event.data === 'changed') emitLocal();
      };
      sharedChannel = channel;
    } catch {
      /* Restricted origins may deny BroadcastChannel; local wake-ups still work. */
    }
  };

  const releaseChannelIfIdle = () => {
    if (listeners.size > 0 || !sharedChannel) return;
    try {
      sharedChannel.close();
    } catch {
      /* Ignore channel close errors on teardown. */
    }
    sharedChannel = undefined;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      ensureChannel();
      return () => {
        listeners.delete(listener);
        releaseChannelIfIdle();
      };
    },
    notify() {
      if (channelName && typeof BroadcastChannel === 'function') {
        let ephemeral: BroadcastChannel | undefined;
        try {
          const channel = sharedChannel ?? (ephemeral = new BroadcastChannel(channelName));
          channel.postMessage('changed');
        } catch {
          /* Restricted origins may deny BroadcastChannel; still notify local subscribers. */
        } finally {
          if (ephemeral) {
            try {
              ephemeral.close();
            } catch {
              /* Ignore ephemeral channel close errors. */
            }
          }
        }
      }
      emitLocal();
    }
  };
}

/**
 * Transient transport, timeout, rate-limit and server errors retry with
 * back-off; permanent client, auth and gone statuses stop polling.
 */
export function isRetryablePollError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (typeof status === 'number') {
    return status === 0 || status === 408 || status === 429 || status >= 500;
  }
  return true;
}

/** Preserves the previous reference when fresh poll JSON has identical value. */
export function keepUnchangedJson<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;
  try {
    return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
  } catch {
    return next;
  }
}

export function isDocumentHidden(): boolean {
  return (
    typeof document !== 'undefined' &&
    (document.hidden === true || document.visibilityState === 'hidden')
  );
}

export type PollOutcome =
  | 'active'
  | 'idle'
  | 'stop'
  | { readonly status?: 'active' | 'idle'; readonly delayMs: number }
  | void;

export interface IdlePollContext {
  readonly signal: AbortSignal;
}

export interface IdlePollOptions {
  readonly enabled?: boolean;
  readonly immediate?: boolean;
  readonly intervalMs: number;
  readonly idleIntervalsMs?: readonly number[];
  readonly maxIntervalMs?: number;
  readonly errorIntervalsMs?: readonly number[];
  readonly maxErrorIntervalMs?: number;
  readonly shouldRetryError?: (error: unknown) => boolean;
  readonly onError?: (error: unknown) => void;
  readonly signal?: PollSignal;
  readonly wakeOnFocus?: boolean;
  readonly wakeOnOnline?: boolean;
  readonly resetKey?: unknown;
  readonly poll: (context: IdlePollContext) => Promise<PollOutcome> | PollOutcome;
}

/**
 * Managed timer poller with idle back-off, hidden-tab suspension, immediate
 * visibility/signal wake-up, transient error back-off, and permanent-error stop.
 */
export function useIdlePoll(options: IdlePollOptions): void {
  const {
    enabled = true,
    immediate = true,
    intervalMs,
    idleIntervalsMs,
    maxIntervalMs,
    errorIntervalsMs,
    maxErrorIntervalMs,
    shouldRetryError,
    onError,
    signal,
    wakeOnFocus = false,
    wakeOnOnline = true,
    resetKey,
    poll
  } = options;

  const pollRef = useRef(poll);
  pollRef.current = poll;
  const immediateRef = useRef(immediate);
  immediateRef.current = immediate;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const shouldRetryErrorRef = useRef(shouldRetryError);
  shouldRetryErrorRef.current = shouldRetryError;
  const intervalRef = useRef(intervalMs);
  intervalRef.current = intervalMs;
  const idleIntervalsRef = useRef(idleIntervalsMs);
  idleIntervalsRef.current = idleIntervalsMs;
  const maxIntervalRef = useRef(maxIntervalMs);
  maxIntervalRef.current = maxIntervalMs;
  const errorIntervalsRef = useRef(errorIntervalsMs);
  errorIntervalsRef.current = errorIntervalsMs;
  const maxErrorIntervalRef = useRef(maxErrorIntervalMs);
  maxErrorIntervalRef.current = maxErrorIntervalMs;

  useEffect(() => {
    if (!enabled) return;

    let disposed = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activePass: AbortController | undefined;
    let demanded = false;
    let signalWakeWhileInFlight = false;
    let idleCount = 0;
    let errorCount = 0;

    const computeIdleDelay = (misses: number): number => {
      const ladder = idleIntervalsRef.current;
      if (ladder && ladder.length > 0) {
        return ladder[Math.min(misses - 1, ladder.length - 1)]!;
      }
      const base = intervalRef.current;
      const cap = maxIntervalRef.current ?? Math.max(base * 4, 15_000);
      return Math.min(cap, base * 2 ** Math.min(Math.max(0, misses - 1), 10));
    };

    const computeErrorDelay = (failures: number): number => {
      const ladder = errorIntervalsRef.current;
      if (ladder && ladder.length > 0) {
        return ladder[Math.min(failures - 1, ladder.length - 1)]!;
      }
      const base = intervalRef.current;
      const cap = maxErrorIntervalRef.current ?? Math.max(base * 4, 30_000);
      return Math.min(cap, base * 2 ** Math.min(Math.max(0, failures - 1), 10));
    };

    const schedule = (delayMs: number) => {
      clearTimeout(timer);
      timer = undefined;
      if (disposed || stopped || isDocumentHidden()) return;
      const safeDelay = Number.isFinite(delayMs)
        ? Math.max(0, delayMs)
        : Math.max(0, intervalRef.current);
      timer = setTimeout(() => {
        timer = undefined;
        void runPass();
      }, safeDelay);
    };

    const runPass = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (disposed || stopped || activePass || isDocumentHidden()) return;
      const pass = new AbortController();
      activePass = pass;
      let nextDelay = intervalRef.current;
      try {
        const outcome = await pollRef.current({ signal: pass.signal });
        if (disposed || pass.signal.aborted) return;
        errorCount = 0;
        if (outcome === 'stop') {
          stopped = true;
          return;
        }
        if (outcome === 'idle') {
          idleCount += 1;
          nextDelay = computeIdleDelay(idleCount);
        } else if (typeof outcome === 'object' && outcome !== null && 'delayMs' in outcome) {
          if (outcome.status === 'idle') idleCount += 1;
          else idleCount = 0;
          nextDelay = outcome.delayMs;
        } else {
          idleCount = 0;
          nextDelay = intervalRef.current;
        }
      } catch (error) {
        if (disposed || pass.signal.aborted) return;
        onErrorRef.current?.(error);
        const canRetry = (shouldRetryErrorRef.current ?? isRetryablePollError)(error);
        if (!canRetry) {
          stopped = true;
          return;
        }
        errorCount += 1;
        nextDelay = computeErrorDelay(errorCount);
      } finally {
        if (activePass === pass) {
          activePass = undefined;
          if (signalWakeWhileInFlight) {
            stopped = false;
            signalWakeWhileInFlight = false;
          }
          if (!disposed && !stopped && !isDocumentHidden()) {
            const immediateFollowUp = demanded;
            demanded = false;
            schedule(immediateFollowUp ? 0 : nextDelay);
          } else {
            demanded = false;
          }
        }
      }
    };

    const wake = (recoverStopped = false) => {
      if (disposed) return;
      if (recoverStopped) stopped = false;
      if (stopped) return;
      idleCount = 0;
      errorCount = 0;
      if (isDocumentHidden()) return;
      if (activePass) {
        demanded = true;
        if (recoverStopped) signalWakeWhileInFlight = true;
      } else {
        clearTimeout(timer);
        timer = undefined;
        void runPass();
      }
    };

    const onVisibilityChange = () => {
      clearTimeout(timer);
      timer = undefined;
      if (isDocumentHidden()) {
        demanded = false;
        signalWakeWhileInFlight = false;
        activePass?.abort();
        activePass = undefined;
      } else {
        wake(false);
      }
    };

    const onFocusOrOnline = () => wake(false);
    const unsubscribeSignal = signal?.subscribe(() => wake(true));

    document.addEventListener('visibilitychange', onVisibilityChange);
    if (wakeOnFocus) window.addEventListener('focus', onFocusOrOnline);
    if (wakeOnOnline) window.addEventListener('online', onFocusOrOnline);

    if (!isDocumentHidden()) {
      if (immediateRef.current) void runPass();
      else schedule(intervalRef.current);
    }

    return () => {
      disposed = true;
      clearTimeout(timer);
      activePass?.abort();
      activePass = undefined;
      unsubscribeSignal?.();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (wakeOnFocus) window.removeEventListener('focus', onFocusOrOnline);
      if (wakeOnOnline) window.removeEventListener('online', onFocusOrOnline);
    };
  }, [enabled, resetKey, signal, wakeOnFocus, wakeOnOnline]);
}
