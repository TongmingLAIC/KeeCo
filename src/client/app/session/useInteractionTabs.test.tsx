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
    expect(interactionsApi.listResources).toHaveBeenCalledWith(undefined, 'session');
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

  it('queues an immediate discovery refresh on settle when returning visible mid-flight', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (value: { resources: InteractionResourceSummary[] }) => void;
    const listResources = vi
      .spyOn(interactionsApi, 'listResources')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValue({ resources: [row('fresh')] });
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

      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));

      expect(listResources).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFirst({ resources: [] });
        await Promise.resolve();
      });

      expect(listResources).toHaveBeenCalledTimes(2);
      expect(attach).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });
});
