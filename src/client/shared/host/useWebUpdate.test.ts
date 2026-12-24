import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWebUpdate } from './useWebUpdate';

const entry = document.createElement('script');
const shell = '<div id="root"><div class="keeco-startup" data-boot></div></div>';
const script = '<script type="module" crossorigin src="/assets/index-NewBuild.js"></script>';
const page = (html = script + shell, age = '0') =>
  new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', age } });
const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('DEV', false);
  vi.stubGlobal('fetch', vi.fn());
  entry.type = 'module';
  entry.src = '/assets/index-OldBuild.js';
  document.head.append(entry);
});

afterEach(() => {
  entry.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('detects a different production entry and clears the notice on rollback', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(page())
    .mockResolvedValueOnce(page(entry.outerHTML + shell));
  const { result } = renderHook(() => useWebUpdate());
  expect(result.current).toBeNull();
  await tick();
  expect(fetch).toHaveBeenCalledWith(
    'http://localhost/index.html',
    expect.objectContaining({
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer'
    })
  );
  expect(result.current).toBe('NewBuild');
  await tick();
  expect(result.current).toBeNull();
});

it('ignores failed checks, stale responses, login pages and invalid entry scripts', async () => {
  vi.mocked(fetch)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page(script + shell, '200'))
    .mockResolvedValueOnce(page(script + '<form id="login"></form>'))
    .mockResolvedValueOnce(page(script.replace('/assets/', 'https://example.org/assets/') + shell))
    .mockResolvedValueOnce(page());
  const { result } = renderHook(() => useWebUpdate());
  for (let check = 0; check < 4; check++) {
    await tick();
    expect(result.current).toBeNull();
  }
  await tick();
  expect(result.current).toBe('NewBuild');
});

it('skips hidden tabs, limits checks on return and stops on unmount', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  vi.mocked(fetch).mockResolvedValueOnce(page());
  const { result, unmount } = renderHook(() => useWebUpdate());
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(result.current).toBe('NewBuild');
  window.dispatchEvent(new Event('focus'));
  unmount();
  await tick();
  window.dispatchEvent(new Event('focus'));
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['dev', 'desktop', 'mobile', 'disabled'])('does not probe in %s mode', async (mode) => {
  if (mode === 'dev') vi.stubEnv('DEV', true);
  if (mode === 'desktop')
    vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  if (mode === 'mobile') vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  renderHook(() => useWebUpdate(mode !== 'disabled'));
  await tick();
  expect(fetch).not.toHaveBeenCalled();
});
