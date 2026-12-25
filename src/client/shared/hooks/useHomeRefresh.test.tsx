import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { ApiError } from '@keeco/shared/api';
import { useHomeRefresh } from './useHomeRefresh';

let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function mount(read = vi.fn().mockResolvedValue({ title: '当前数据' }), identity = 'owner') {
  const result = renderHook(
    () => {
      useHomeRefresh(identity, true);
      return useQuery({
        queryKey: ['home-dashboard', identity, 'pending'],
        queryFn: read,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false
      });
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    }
  );
  return { ...result, read };
}
const advance = async (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it('merges bursts, bounds continuous events, and only refreshes matching sources and identities', async () => {
  const { read } = mount();
  await advance(1);
  const other = vi.fn().mockResolvedValue('other');
  await client.fetchQuery({
    queryKey: ['home-dashboard', 'another-account', 'pending'],
    queryFn: other
  });
  for (let i = 0; i < 8; i++) window.dispatchEvent(new Event('keeco-projects-changed'));
  await advance(249);
  expect(read).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(read).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event('keeco-session-metadata-changed'));
  await advance(250);
  expect(read).toHaveBeenCalledTimes(3);
  for (let i = 0; i < 12; i++) {
    window.dispatchEvent(new Event('keeco-projects-changed'));
    await advance(200);
  }
  expect(read).toHaveBeenCalledTimes(4);
  expect(other).toHaveBeenCalledTimes(1);
});

it('pauses hidden and offline polling then reconciles once on resume', async () => {
  const { read } = mount();
  await advance(1);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('keeco-projects-changed'));
  expect(vi.getTimerCount()).toBe(0);
  await advance(90_000);
  expect(read).toHaveBeenCalledTimes(1);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('focus'));
  await advance(250);
  expect(read).toHaveBeenCalledTimes(2);
});

it('backs off failed reads, keeps recoverable content, clears denied data, and resets after success', async () => {
  const read = vi.fn().mockResolvedValue({ title: '已获准内容' });
  const { result } = mount(read);
  await advance(5);
  read.mockRejectedValue(new Error('offline'));
  await advance(30_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.data?.title).toBe('已获准内容');
  await advance(59_000);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockRejectedValue(new ApiError(403, '撤权'));
  await advance(1_000);
  expect(read).toHaveBeenCalledTimes(3);
  await advance(5);
  expect(result.current.data).toBeUndefined();
  await advance(119_000);
  expect(read).toHaveBeenCalledTimes(3);
  read.mockResolvedValue({ title: '重新授权' });
  await advance(1_000);
  expect(read).toHaveBeenCalledTimes(4);
  await advance(30_000);
  expect(read).toHaveBeenCalledTimes(5);
});

it('does not cancel a slow read; an event received during it is reconciled after completion', async () => {
  let finish!: (value: unknown) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    )
    .mockResolvedValue({ title: '后来数据' });
  mount(read);
  await advance(1);
  window.dispatchEvent(new Event('keeco-projects-changed'));
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => finish({ title: '旧快照' }));
  await advance(1_000);
  expect(read).toHaveBeenCalledTimes(2);
  cleanup();
  await advance(90_000);
  expect(read).toHaveBeenCalledTimes(2);
});
