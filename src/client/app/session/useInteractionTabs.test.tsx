import { act, cleanup, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { useWorkspaceTabs } from '../workspace/useWorkspaceTabs';
import { useInteractionTabs } from './useInteractionTabs';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';
const row = (id: string): InteractionResourceSummary => ({
  resourceId: id,
  kind: 'browser',
  status: 'active',
  fence: 1,
  createdAt: '2026-10-17',
  updatedAt: '2026-10-17'
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('agent resource tabs', () => {
  function useSessionResourceTabs(showBrowser = true, sessionId = 's1') {
    const tabs = useWorkspaceTabs(sessionId);
    useInteractionTabs({
      sessionId,
      enabled: true,
      isCurrent: tabs.isCurrent,
      showBrowser,
      attach: tabs.attach
    });
    return tabs;
  }

  it('reveals the newest authorized browser on desktop and follows a new browser once', async () => {
    vi.useFakeTimers();
    let rows = [row('two'), row('one')];
    vi.spyOn(interactionsApi, 'listResources').mockImplementation(async () => ({
      resources: rows
    }));
    const { result } = renderHook(() => useSessionResourceTabs(true, 's1'));
    await act(async () => {});
    expect(interactionsApi.listResources).toHaveBeenCalledWith(
      undefined,
      's1',
      expect.any(AbortSignal)
    );
    expect(result.current.active).toBe('interaction:two');
    expect(result.current.tabs.map((tab) => tab.key)).toEqual([
      'interaction:one',
      'interaction:two'
    ]);
    act(() => result.current.hide());
    const poll = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    await poll();
    expect(result.current.active).toBeNull();
    rows = [row('three'), ...rows];
    // The unchanged pass backed off to 6s; two windows reach the changed pass.
    await poll();
    await poll();
    expect(result.current.active).toBe('interaction:three');
    act(() => result.current.close('interaction:three'));
    await poll();
    expect(result.current.tabs.map((tab) => tab.key)).toEqual([
      'interaction:one',
      'interaction:two'
    ]);
  });

  it.each([
    { kind: 'computer' as const, showBrowser: true },
    { kind: 'browser' as const, showBrowser: false }
  ])(
    'attaches $kind in the background when showBrowser=$showBrowser',
    async ({ kind, showBrowser }) => {
      vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({
        resources: [{ ...row('one'), kind }]
      });
      const { result } = renderHook(() =>
        useSessionResourceTabs(showBrowser, `s2-${kind}-${showBrowser}`)
      );
      await waitFor(() => expect(result.current.tabs).toHaveLength(1));
      expect(result.current.active).toBeNull();
    }
  );

  it('discards in-flight discovery after account/session scope is revoked', async () => {
    let resolve!: (value: { resources: InteractionResourceSummary[] }) => void;
    vi.spyOn(interactionsApi, 'listResources').mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        })
    );
    const attach = vi.fn(),
      isCurrent = () => true;
    const hook = renderHook(() =>
      useInteractionTabs({
        sessionId: 's3',
        enabled: true,
        isCurrent,
        showBrowser: true,
        attach
      })
    );
    hook.unmount();
    await act(async () => resolve({ resources: [row('old')] }));
    expect(attach).not.toHaveBeenCalled();
  });

  it('pauses resource discovery while hidden, refreshes immediately when visible, and backs off while unchanged', async () => {
    vi.useFakeTimers();
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockResolvedValue({ resources: [row('one')] });
    try {
      renderHook(() => useSessionResourceTabs(true, 's4'));
      await act(async () => {});
      expect(listResources).toHaveBeenCalledTimes(1);

      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12000);
      });
      expect(listResources).toHaveBeenCalledTimes(1);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {});
      expect(listResources).toHaveBeenCalledTimes(2);

      // The unchanged pass after the forced visible refresh backs off to 6s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('aborts in-flight discovery on hide and discards stale results when returning visible', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (value: { resources: InteractionResourceSummary[] }) => void;
    const signals: Array<AbortSignal | undefined> = [];
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockImplementationOnce(
        (_kind, _session, signal) =>
          new Promise((resolve) => {
            signals.push(signal);
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(async (_kind, _session, signal) => {
        signals.push(signal);
        return { resources: [row('fresh')] };
      });
    const attach = vi.fn();
    try {
      renderHook(() =>
        useInteractionTabs({
          sessionId: 's5',
          enabled: true,
          isCurrent: () => true,
          showBrowser: true,
          attach
        })
      );
      expect(listResources).toHaveBeenCalledTimes(1);
      expect(signals[0]?.aborted).toBe(false);

      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(signals[0]?.aborted).toBe(true);

      // Returning visible before the aborted flight settles queues one refresh on settle without overlapping requests.
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(listResources).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFirst({ resources: [row('stale-closed')] });
        await Promise.resolve();
      });

      expect(listResources).toHaveBeenCalledTimes(2);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledWith(
        expect.objectContaining({ resourceId: 'fresh' }),
        'foreground',
        undefined
      );
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('backs off discovery while the resource set is unchanged and returns to 3s on a change', async () => {
    vi.useFakeTimers();
    let rows = [row('one')];
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockImplementation(async () => ({ resources: rows }));
    try {
      renderHook(() => useSessionResourceTabs(true, 's6'));
      await act(async () => {});
      expect(listResources).toHaveBeenCalledTimes(1);
      // Unchanged passes double the delay: polls land at 3s, 9s, 21s...
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12000);
      });
      expect(listResources).toHaveBeenCalledTimes(4);
      // A changed resource set returns to the fast 3s poll.
      rows = [row('two'), ...rows];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(listResources).toHaveBeenCalledTimes(5);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(listResources).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers the first discovery after a fresh remount of the same session', async () => {
    vi.useFakeTimers();
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockResolvedValue({ resources: [row('one')] });
    try {
      renderHook(() => useSessionResourceTabs(true, 's7'));
      await act(async () => {});
      expect(listResources).toHaveBeenCalledTimes(1);
      cleanup();
      renderHook(() => useSessionResourceTabs(true, 's7'));
      await act(async () => {});
      expect(listResources).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(listResources).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
