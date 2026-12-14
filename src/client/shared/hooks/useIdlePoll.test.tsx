import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPollSignal,
  isRetryablePollError,
  keepUnchangedJson,
  useIdlePoll,
  type IdlePollOptions
} from './useIdlePoll';

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  Object.defineProperty(document, 'visibilityState', {
    value: hidden ? 'hidden' : 'visible',
    configurable: true
  });
}

function Harness(props: IdlePollOptions) {
  useIdlePoll(props);
  return null;
}

describe('useIdlePoll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setHidden(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    setHidden(false);
  });

  it('steps through idle back-off on idle outcomes and resets immediately on active outcome', async () => {
    let mode: 'idle' | 'active' = 'idle';
    const poll = vi.fn(async () => mode);

    render(<Harness intervalMs={2000} idleIntervalsMs={[2000, 5000, 15000]} poll={poll} />);
    await act(async () => {});
    expect(poll).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(poll).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14999);
    });
    expect(poll).toHaveBeenCalledTimes(3);

    mode = 'active';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(4);

    // Active outcome restores the fast 2s cadence.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(poll).toHaveBeenCalledTimes(5);
  });

  it('aborts in-flight poll when hidden, suspends timers while hidden, and wakes immediately on return', async () => {
    const abortedSignals: boolean[] = [];
    let releaseFirst: (() => void) | undefined;
    const poll = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<'idle'>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              abortedSignals.push(true);
              resolve('idle');
            },
            { once: true }
          );
          if (!releaseFirst) {
            releaseFirst = () => resolve('idle');
          } else {
            resolve('idle');
          }
        })
    );

    render(<Harness intervalMs={1500} maxIntervalMs={12000} poll={poll} />);
    await act(async () => {});
    expect(poll).toHaveBeenCalledTimes(1);

    // Hide while pass #1 is still in flight -> aborts pass #1 and suspends scheduling.
    setHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(abortedSignals).toEqual([true]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(poll).toHaveBeenCalledTimes(1);

    // Returning to visible drops backoff and fires immediately.
    setHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('stops polling permanently on non-retryable 4xx errors and backs off transient 5xx errors', async () => {
    const onError = vi.fn();
    let status = 503;
    const poll = vi.fn(async () => {
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    });

    render(<Harness intervalMs={1000} maxErrorIntervalMs={8000} onError={onError} poll={poll} />);
    await act(async () => {});
    expect(poll).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // First transient error retries at 1000ms, then backs off exponentially to 2000ms, 4000ms...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(poll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    // Now fail with permanent 404 on the 2000ms retry -> polling stops completely.
    status = 404;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(poll).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('coalesces external PollSignal notifications during an in-flight pass and recovers stopped polls', async () => {
    const signal = createPollSignal();
    let resolveInFlight: ((value: 'idle' | 'stop') => void) | undefined;
    const poll = vi.fn(
      () =>
        new Promise<'idle' | 'stop'>((resolve) => {
          resolveInFlight = resolve;
        })
    );

    render(<Harness intervalMs={3000} signal={signal} poll={poll} />);
    await act(async () => {});
    expect(poll).toHaveBeenCalledTimes(1);

    // Signal fires while pass #1 is still in flight -> follow-up runs immediately after pass #1 settles.
    await act(async () => {
      signal.notify();
    });
    expect(poll).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveInFlight?.('idle');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    // Settle pass #2 as terminal 'stop', then verify explicit signal.notify() wakes it again.
    await act(async () => {
      resolveInFlight?.('stop');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    await act(async () => {
      signal.notify();
    });
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('classifies HTTP statuses and preserves unchanged JSON references', () => {
    expect(isRetryablePollError({ status: 0 })).toBe(true);
    expect(isRetryablePollError({ status: 408 })).toBe(true);
    expect(isRetryablePollError({ status: 429 })).toBe(true);
    expect(isRetryablePollError({ status: 502 })).toBe(true);
    expect(isRetryablePollError({ status: 400 })).toBe(false);
    expect(isRetryablePollError({ status: 401 })).toBe(false);
    expect(isRetryablePollError({ status: 403 })).toBe(false);
    expect(isRetryablePollError({ status: 404 })).toBe(false);
    expect(isRetryablePollError({ status: 410 })).toBe(false);
    expect(isRetryablePollError(new TypeError('Failed to fetch'))).toBe(true);

    const prev = { a: 1, nested: ['x'] };
    expect(keepUnchangedJson(prev, { a: 1, nested: ['x'] })).toBe(prev);
    const changed = { a: 2, nested: ['x'] };
    expect(keepUnchangedJson(prev, changed)).toBe(changed);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(keepUnchangedJson(prev as Record<string, unknown>, circular)).toBe(circular);
  });

  it('does not tear down polling when immediate flips dynamically and preserves signal wake-ups over stale stop', async () => {
    const signal = createPollSignal();
    let resolvePass: ((value: 'idle' | 'stop') => void) | undefined;
    const poll = vi.fn(
      (_ctx: { signal: AbortSignal }) =>
        new Promise<'idle' | 'stop'>((resolve) => {
          resolvePass = resolve;
        })
    );

    const view = render(
      <Harness
        immediate
        intervalMs={1000}
        idleIntervalsMs={[1000, 3000]}
        signal={signal}
        poll={poll}
      />
    );
    await act(async () => {});
    expect(poll).toHaveBeenCalledTimes(1);

    // Flipping immediate from true to false mid-flight must not abort or restart the effect.
    view.rerender(
      <Harness
        immediate={false}
        intervalMs={1000}
        idleIntervalsMs={[1000, 3000]}
        signal={signal}
        poll={poll}
      />
    );
    expect(poll.mock.calls[0]?.[0]?.signal.aborted).toBe(false);

    // Signal arrives while pass #1 is in flight; even if pass #1 returns stale 'stop',
    // the signal wake-up must still schedule a fresh pass.
    await act(async () => {
      signal.notify();
    });
    await act(async () => {
      resolvePass?.('stop');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(poll).toHaveBeenCalledTimes(2);

    // Unmounting aborts the active pass.
    view.unmount();
    expect(poll.mock.calls[1]?.[0]?.signal.aborted).toBe(true);
  });

  it('still delivers local signal notifications when BroadcastChannel throws', () => {
    const original = globalThis.BroadcastChannel;
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: class BrokenBroadcastChannel {
        constructor() {
          throw new Error('SecurityError');
        }
      }
    });
    try {
      const signal = createPollSignal({ channelName: 'restricted-channel' });
      const listener = vi.fn();
      const unsubscribe = signal.subscribe(listener);
      signal.notify();
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    } finally {
      Object.defineProperty(globalThis, 'BroadcastChannel', {
        configurable: true,
        value: original
      });
    }
  });
});
