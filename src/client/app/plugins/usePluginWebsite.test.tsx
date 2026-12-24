import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';
import { useSessionTabs } from '../session/useSessionTabs';
import { usePluginWebsite } from './usePluginWebsite';

const url = 'https://business.example/login';
const resource: InteractionResourceSummary = {
  resourceId: 'fresh',
  kind: 'browser',
  status: 'ready',
  fence: 1,
  createdAt: '',
  updatedAt: ''
};
function useWebsite(sessionId: string) {
  const tabs = useSessionTabs(sessionId);
  const open = usePluginWebsite(tabs, sessionId);
  if (!open) throw new Error('Missing website contribution fixture');
  return { tabs, open };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens the configured site once for a mention and immediate submit, then reuses its logged-in tab', async () => {
  const list = vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({
    resources: [{ ...resource, resourceId: 'other', url: 'https://other.example/' }]
  });
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const { result } = renderHook(() => useWebsite('session'));
  act(() => result.current.tabs.openTool('browser'));
  await act(async () => {
    await Promise.all([result.current.open(url, true), result.current.open(url, false)]);
  });
  expect(list).toHaveBeenCalledWith('browser', 'session');
  expect(launch).toHaveBeenCalledExactlyOnceWith({ kind: 'browser', sessionId: 'session', url });
  expect(result.current.tabs.tabs.map((tab) => tab.key)).toEqual(['interaction:fresh']);
  list.mockResolvedValue({ resources: [{ ...resource, url: 'https://business.example/home' }] });
  await act(async () => result.current.open(url, true));
  expect(launch).toHaveBeenCalledTimes(1);
  expect(result.current.tabs.tabs[0]).toMatchObject({ url: 'https://business.example/home' });
});

it('does not attach a slow launch to a different conversation', async () => {
  vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({ resources: [] });
  let complete!: (resource: InteractionResourceSummary) => void;
  const pending = new Promise<InteractionResourceSummary>((resolve) => {
    complete = resolve;
  });
  const launch = vi.spyOn(interactionsApi, 'launch').mockReturnValue(pending);
  const stop = vi
    .spyOn(interactionsApi, 'stop')
    .mockResolvedValue({ stopped: true, stopConfirmed: true, leftovers: [] });
  const { result, rerender } = renderHook(useWebsite, { initialProps: 'one' });
  const opening = result.current.open(url, true);
  await vi.waitFor(() => expect(launch).toHaveBeenCalled());
  rerender('two');
  complete(resource);
  await expect(opening).rejects.toThrow();
  expect(stop).toHaveBeenCalledWith(resource.resourceId, 'plugin-website-session-changed');
  expect(result.current.tabs.tabs).toEqual([]);
});

it('checks for closed resources again when sending a previously selected plugin', async () => {
  const list = vi.spyOn(interactionsApi, 'listResources');
  list.mockResolvedValueOnce({ resources: [{ ...resource, url }] });
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const { result } = renderHook(() => useWebsite('session'));
  await act(async () => result.current.open(url, true));
  list.mockResolvedValueOnce({ resources: [{ ...resource, url, status: 'closed' }] });
  await act(async () => result.current.open(url, false));
  expect(launch).toHaveBeenCalledExactlyOnceWith({ kind: 'browser', sessionId: 'session', url });
});
