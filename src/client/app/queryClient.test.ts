import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { queryClient } from './queryClient';
import { apiGet } from '../shared/api/client';
import { ApiError } from '../shared/api/errors';

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('surfaces a persistent API failure after one transport recovery cycle', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async (_url: string) => new Response('{}', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const observer = new QueryObserver(queryClient, {
    queryKey: ['outage'],
    queryFn: () => apiGet('/api/v1/projects')
  });
  const unsubscribe = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(30_000);
  expect(observer.getCurrentResult().status).toBe('error');
  const reads = () => fetch.mock.calls.filter(([url]) => url === '/api/v1/projects').length;
  expect(reads()).toBe(10);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads()).toBe(10);
  unsubscribe();
});

it('does not retry permission failures at the query layer', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  await expect(
    queryClient.fetchQuery({
      queryKey: ['forbidden'],
      queryFn: () => apiGet('/api/v1/projects')
    })
  ).rejects.toMatchObject({ status: 403 });
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([401, 403, 404, 409])(
  'does not revive a rejected read (%i) on the next outage',
  async (status) => {
    const queryKey = ['resource'];
    const queryFn = vi
      .fn()
      .mockResolvedValueOnce('previous')
      .mockRejectedValueOnce(new ApiError(503, 'offline'))
      .mockRejectedValueOnce(new ApiError(status, 'unavailable'))
      .mockRejectedValueOnce(new ApiError(503, 'offline'))
      .mockResolvedValueOnce('current');
    const read = () => queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0 });
    await read();
    await expect(read()).rejects.toMatchObject({ status: 503 });
    expect(queryClient.getQueryData(queryKey)).toBe('previous');
    await expect(read()).rejects.toMatchObject({ status });
    expect(queryClient.getQueryState(queryKey)).toMatchObject({ status: 'error', data: undefined });
    await expect(read()).rejects.toMatchObject({ status: 503 });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    await expect(read()).resolves.toBe('current');
  }
);

it('retains bounded native readiness retries because that path has no HTTP recovery', async () => {
  vi.useFakeTimers();
  const queryFn = vi
    .fn()
    .mockRejectedValueOnce(
      new ApiError(503, 'starting', { code: 'mobile_native_runtime_not_ready' })
    )
    .mockResolvedValueOnce({ ready: true });
  const result = queryClient.fetchQuery({ queryKey: ['native-startup'], queryFn });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual({ ready: true });
  expect(queryFn).toHaveBeenCalledTimes(2);
});

it('can read the native owner while the WebView is offline', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.resetModules();
  const { queryClient: mobileClient } = await import('./queryClient');
  onlineManager.setOnline(false);
  try {
    expect(mobileClient.getDefaultOptions().queries?.networkMode).toBe('always');
    const read = vi.fn(async () => ({ projects: [] }));
    await expect(
      mobileClient.fetchQuery({ queryKey: ['projects'], queryFn: read })
    ).resolves.toEqual({
      projects: []
    });
    expect(read).toHaveBeenCalledOnce();
  } finally {
    mobileClient.clear();
    onlineManager.setOnline(true);
  }
});
