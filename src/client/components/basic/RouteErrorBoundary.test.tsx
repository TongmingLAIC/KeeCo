import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { RouteErrorBoundary } from './RouteErrorBoundary';

vi.mock('../../shared/telemetry/rum', () => ({ reportFrontendError: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  cleanup();
});

function renderRouteFailure(error: unknown) {
  const router = createBrowserRouter([
    {
      path: '/',
      errorElement: <RouteErrorBoundary />,
      loader: () => {
        throw error;
      },
      element: <p>会话页面</p>
    }
  ]);
  return render(<RouterProvider router={router} />);
}

/** The route boundary reloads through window.location, which jsdom forbids. */
function stubReload() {
  const reload = vi.fn();
  vi.stubGlobal(
    'window',
    new Proxy(window, {
      get: (target, key) =>
        key === 'location'
          ? { reload, pathname: '/', search: '' }
          : Reflect.get(target, key, target)
    })
  );
  return reload;
}

describe('route error recovery', () => {
  it.each([
    'Unable to preload CSS for ./SessionPage (see ./SessionPage-B2OZbt_Y.js)',
    'Failed to fetch dynamically imported module: https://platform.tlaic.ac.cn/assets/SessionPage-B2OZbt_Y.js',
    'Importing a module script failed.',
    'Loading CSS chunk 12 failed.',
    'TypeError: Failed to fetch'
  ])(
    'recovers a stale-build module failure (%s) by reloading the document',
    async (message) => {
      const reload = stubReload();
      renderRouteFailure(new Error(message));
      expect(await screen.findByText('页面版本已更新')).toBeTruthy();
      expect(reload).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(reload).toHaveBeenCalledTimes(1);
      // The sessionStorage marker keeps one failure from becoming a reload loop.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(reload).toHaveBeenCalledTimes(1);
    },
    10000
  );

  it('shows the hard failure state without reloading for ordinary errors', async () => {
    const reload = stubReload();
    renderRouteFailure(new Error('Request failed with status 403'));
    expect(await screen.findByText('页面加载失败')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(reload).not.toHaveBeenCalled();
  }, 10000);
});
