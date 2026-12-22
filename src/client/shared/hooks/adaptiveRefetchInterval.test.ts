import { describe, expect, it } from 'vitest';
import { adaptiveRefetchInterval } from './adaptiveRefetchInterval';
import { isRetryablePollError } from './useIdlePoll';

function makeQuery<T>(
  data: T,
  status: 'success' | 'error' | 'pending' = 'success',
  count = 1,
  error?: unknown
) {
  return {
    state: {
      data,
      error,
      dataUpdatedAt: status === 'error' ? 0 : 100,
      errorUpdatedAt: status === 'error' ? 100 : 0,
      dataUpdateCount: status === 'error' ? 0 : count,
      errorUpdateCount: status === 'error' ? count : 0,
      status
    }
  };
}

describe('adaptiveRefetchInterval', () => {
  it('doubles on unchanged idle polls up to maxMs and resets on changed data or same-ms updates', () => {
    const interval = adaptiveRefetchInterval<{ count: number }>({
      activeMs: 5000,
      maxMs: 30_000
    });
    const stable = { count: 1 };
    const q = makeQuery(stable, 'success', 1);
    expect(interval(q)).toBe(5000);
    // Repeated invocation with unchanged update count (e.g. re-render) must not inflate delay.
    expect(interval(q)).toBe(5000);

    q.state.dataUpdateCount = 2;
    expect(interval(q)).toBe(10_000);
    q.state.dataUpdateCount = 3;
    expect(interval(q)).toBe(20_000);
    q.state.dataUpdateCount = 4;
    expect(interval(q)).toBe(30_000);
    q.state.dataUpdateCount = 5;
    expect(interval(q)).toBe(30_000);

    // Changed data even within the same millisecond timestamp resets delay via update count.
    q.state.data = { count: 2 };
    q.state.dataUpdateCount = 6;
    expect(interval(q)).toBe(5000);
  });

  it('pins to activeMs while success is active, backs off on error even with stale active data, and resets on recovery', () => {
    const interval = adaptiveRefetchInterval<{ active: boolean }>({
      activeMs: 4000,
      maxMs: 24_000,
      isActive: (d) => Boolean(d?.active)
    });
    const activeData = { active: true };
    const q = makeQuery(activeData, 'success', 1);
    expect(interval(q)).toBe(4000);
    q.state.dataUpdateCount = 2;
    expect(interval(q)).toBe(4000);

    // Direct transition to error while stale data still has active=true must back off.
    q.state.status = 'error';
    q.state.errorUpdateCount = 1;
    expect(interval(q)).toBe(8000);
    q.state.errorUpdateCount = 2;
    expect(interval(q)).toBe(16_000);

    // Recovery with unchanged idle data resets promptly to activeMs.
    q.state.data = { active: false };
    q.state.status = 'success';
    q.state.dataUpdateCount = 3;
    expect(interval(q)).toBe(4000);
    q.state.dataUpdateCount = 4;
    expect(interval(q)).toBe(8000);
    q.state.status = 'error';
    q.state.errorUpdateCount = 3;
    expect(interval(q)).toBe(16_000);
    q.state.status = 'success';
    q.state.dataUpdateCount = 5;
    expect(interval(q)).toBe(4000);
  });

  it('respects custom isEqual comparator when volatile fields change', () => {
    const interval = adaptiveRefetchInterval<{ state: string; checkedAt: number }>({
      activeMs: 5000,
      maxMs: 30_000,
      isEqual: (prev, next) => prev?.state === next?.state
    });
    const q = makeQuery({ state: 'waiting', checkedAt: 1 }, 'success', 1);
    expect(interval(q)).toBe(5000);
    q.state.data = { state: 'waiting', checkedAt: 2 };
    q.state.dataUpdateCount = 2;
    expect(interval(q)).toBe(10_000);
    q.state.data = { state: 'triggered', checkedAt: 3 };
    q.state.dataUpdateCount = 3;
    expect(interval(q)).toBe(5000);
  });

  it('keeps activeMs on initial errors before any data arrives', () => {
    const interval = adaptiveRefetchInterval<{ active: boolean }>({
      activeMs: 4000,
      maxMs: 24_000
    });
    const q = makeQuery<{ active: boolean } | undefined>(undefined, 'error', 1);
    expect(interval(q)).toBe(4000);
    q.state.errorUpdateCount = 2;
    expect(interval(q)).toBe(4000);
  });

  it('backs off initial errors when backOffInitialError is enabled and stops on permanent errors', () => {
    const interval = adaptiveRefetchInterval<{ groups: unknown[] }>({
      activeMs: 15_000,
      maxMs: 120_000,
      backOffInitialError: true,
      shouldRetryError: isRetryablePollError
    });
    const q = makeQuery<{ groups: unknown[] } | undefined>(undefined, 'error', 1, { status: 503 });
    expect(interval(q)).toBe(15_000);
    q.state.errorUpdateCount = 2;
    expect(interval(q)).toBe(30_000);
    q.state.errorUpdateCount = 3;
    expect(interval(q)).toBe(60_000);
    q.state.errorUpdateCount = 4;
    expect(interval(q)).toBe(120_000);

    // Permanent 403 error stops polling immediately.
    q.state.error = { status: 403 };
    q.state.errorUpdateCount = 5;
    expect(interval(q)).toBe(false);
  });
});
