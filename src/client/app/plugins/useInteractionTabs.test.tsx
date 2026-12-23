import { act, cleanup, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { useWorkspaceTabs } from '../workspace/useWorkspaceTabs';
import {
  isInteractionTool,
  useInteractionTabs
} from '@keeco/plugins/interactions/client/session/useInteractionTabs';
import { BrowserActivityProvider } from '@keeco/plugins/interactions/client/session/BrowserActivityIndicator';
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
  it('recognizes interactive tools and qualified operations without matching generic web searches', () => {
    expect(isInteractionTool('browser.open')).toBe(true);
    expect(isInteractionTool('computer.observe')).toBe(true);
    expect(isInteractionTool('plugin.native', 'browser.act')).toBe(true);
    expect(isInteractionTool('web.search')).toBe(false);
    expect(isInteractionTool('external.browser.open')).toBe(false);
  });

  it('stops empty discovery, wakes on a later tool call and notifies the locator without reopening tabs', async () => {
    vi.useFakeTimers();
    const list = vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
    const activity = vi
      .spyOn(interactionsApi, 'browserActivity')
      .mockResolvedValue({ resources: [] });
    const attach = vi.fn();
    const isCurrent = () => true;
    const hook = renderHook(
      ({ activityKey, sessionId }) =>
        useInteractionTabs({
          sessionId,
          enabled: !!activityKey,
          activityKey,
          isCurrent,
          showBrowser: true,
          attach
        }),
      {
        initialProps: { activityKey: '', sessionId: 'one' },
        wrapper: ({ children }) => (
          <BrowserActivityProvider enabled getSessionDetail={vi.fn()}>
            {children}
          </BrowserActivityProvider>
        )
      }
    );
    expect(list).not.toHaveBeenCalled();
    hook.rerender({ activityKey: 'opening', sessionId: 'one' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const idle = list.mock.calls.length;
    expect(idle).toBeGreaterThan(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(list).toHaveBeenCalledTimes(idle);
    expect(activity).not.toHaveBeenCalled();
    list.mockResolvedValue({ resources: [row('browser')] });
    hook.rerender({ activityKey: 'opened', sessionId: 'one' });
    await act(async () => {});
    expect(attach).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const settled = activity.mock.calls.length;
    hook.rerender({ activityKey: 'switched-page', sessionId: 'one' });
    await act(async () => {});
    expect(activity).toHaveBeenCalledTimes(settled + 1);
    expect(attach).toHaveBeenCalledOnce();
    hook.rerender({ activityKey: 'switched-page', sessionId: 'two' });
    await act(async () => {});
    expect(attach).toHaveBeenCalledTimes(2);
  });
  function useSessionResourceTabs(showBrowser = true) {
    const tabs = useWorkspaceTabs('session');
    useInteractionTabs({
      sessionId: 'session',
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
    const { result } = renderHook(() => useSessionResourceTabs());
    await act(async () => {});
    expect(interactionsApi.listResources).toHaveBeenCalledWith(
      undefined,
      'session',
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
      const { result } = renderHook(() => useSessionResourceTabs(showBrowser));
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
        sessionId: 'session',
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

  it('pauses 3s resource discovery while hidden and refreshes immediately when visible', async () => {
    vi.useFakeTimers();
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockResolvedValue({ resources: [row('one')] });
    try {
      renderHook(() => useSessionResourceTabs());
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
          sessionId: 'session',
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
});
