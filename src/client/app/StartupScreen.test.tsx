import { act, fireEvent, render, screen } from '@testing-library/react';
import { Suspense, lazy } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ColdStartupScreen, prepareStartup, StartupScreen } from './StartupScreen';
import { startupPromotion } from './startupPromotion';
import products from '../../../public/startup/products.json';

const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const launch = () =>
  render(
    <ColdStartupScreen banner={prepareStartup('zh-CN')}>
      <main />
    </ColdStartupScreen>
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('DEV', false);
  vi.stubGlobal(
    'Image',
    class {
      decode = () => Promise.resolve();
    }
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(products))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('keeps the first launch visible for the full countdown even with a ready workspace', async () => {
  launch();
  await advance(0);
  expect(screen.getByRole('img').getAttribute('src')).toBe('/startup/zhiyu-wide.webp');
  expect(screen.getByText('5 s')).toBeTruthy();
  const workspace = screen.getByRole('main', { hidden: true });
  expect(workspace.closest('[inert]')).toBeTruthy();
  await advance(4999);
  expect(screen.getByText('1 s')).toBeTruthy();
  expect(screen.queryByRole('main')).toBeNull();
  await advance(1);
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('main')).toBe(workspace);
  expect(workspace.closest('[inert]')).toBeNull();
});

it('allows immediate skipping and waits a full day before the next product', async () => {
  launch();
  await advance(0);
  const workspace = screen.getByRole('main', { hidden: true });
  fireEvent.click(screen.getByRole('button', { name: '跳过广告' }));
  expect(screen.getByRole('main')).toBe(workspace);
  expect(screen.queryByRole('status')).toBeNull();
  await advance(86_399_999);
  expect(await startupPromotion(false)).toBeUndefined();
  await advance(1);
  expect((await startupPromotion(false))?.id).toBe('klein');
});

it('allows a development reload to replay the next poster and Escape to dismiss it', async () => {
  vi.stubEnv('DEV', true);
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    { type: 'reload' } as PerformanceNavigationTiming
  ]);
  localStorage.setItem('keeco.startup.promotion', Date.now() + ':zhiyu');
  launch();
  await advance(0);
  expect(screen.getByRole('img').getAttribute('alt')).toContain('拓镜');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('main')).toBeTruthy();
});

it('uses the desktop offer over the mounted workspace and records it only once', async () => {
  const startupPromotionShown = vi.fn(async () => {});
  const getStartupPromotion = vi.fn(async () => 'klein');
  vi.stubGlobal('keecoHost', {
    version: 1,
    getStatus: vi.fn(),
    onStatus: vi.fn(),
    getStartupPromotion,
    startupPromotionShown
  });
  launch();
  await advance(0);
  const workspace = screen.getByRole('main', { hidden: true });
  expect(screen.getByRole('img').getAttribute('alt')).toContain('拓镜');
  expect(startupPromotionShown).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('main')).toBe(workspace);
  expect(screen.queryByRole('status')).toBeNull();
  expect(getStartupPromotion).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('keeco.startup.promotion')).toBeNull();
});

it.each(['/session/123', '/?cid=123', '/#section'])('opens %s directly', (path) => {
  history.replaceState(null, '', path);
  launch();
  expect(screen.getByRole('main')).toBeTruthy();
});

it.each(['reload', 'back_forward'])('bypasses the splash on a production %s', (type) => {
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    { type } as PerformanceNavigationTiming
  ]);
  launch();
  expect(screen.getByRole('main')).toBeTruthy();
});

it('releases the workspace if decoding stalls without counting an impression', async () => {
  let finishDecode!: () => void;
  const image = new Promise<void>((resolve) => {
    finishDecode = resolve;
  });
  vi.stubGlobal(
    'Image',
    class {
      decode = () => image;
    }
  );
  launch();
  await advance(1500);
  expect(screen.getByRole('main')).toBeTruthy();
  finishDecode();
  await advance(100);
  expect(screen.queryByRole('img')).toBeNull();
  expect((await startupPromotion(false))?.id).toBe('zhiyu');
});

it('loads the application during the poster and never returns to the brand after an early skip', async () => {
  let ready!: () => void;
  const app = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const Workspace = lazy(async () => {
    await app;
    return { default: () => <main /> };
  });
  render(
    <ColdStartupScreen banner={prepareStartup('zh-CN')}>
      <Suspense fallback={<StartupScreen />}>
        <Workspace />
      </Suspense>
    </ColdStartupScreen>
  );
  await advance(0);
  expect(screen.getByText('5 s')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '跳过广告' }));
  expect(document.querySelector('.keeco-startup, .keeco-promo')).toBeNull();
  expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
  await act(async () => {
    ready();
  });
  expect(screen.getByRole('main')).toBeTruthy();
});

it('keeps later route fallbacks free of promotion', async () => {
  render(<StartupScreen />);
  await advance(1000);
  expect(screen.queryByRole('img')).toBeNull();
});

it('dismisses the native poster on Android back without leaving the app', async () => {
  const request = vi.fn().mockResolvedValue({});
  let back: (event: unknown) => void;
  vi.stubGlobal('navigator', { ...navigator, onLine: true, userAgent: 'Android' });
  vi.stubGlobal('__keecoNativeBridge', {
    request,
    onEvent: (listener: typeof back) => {
      back = listener;
    }
  });
  launch();
  await advance(0);
  expect(screen.getByRole('img').getAttribute('alt')).toContain('观澜');
  const requestId = 'nbk-0123456789abcdef';
  act(() => back({ kind: 'navigation.back', requestId, issuedAt: Date.now() }));
  expect(screen.getByRole('main')).toBeTruthy();
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: 'navigation.back.consume',
      payload: { requestId, consumed: true }
    })
  );
});
