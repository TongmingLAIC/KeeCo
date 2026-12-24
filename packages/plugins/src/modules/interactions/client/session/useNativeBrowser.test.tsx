import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NativeBrowserPage } from '@keeco/contracts';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { mountNativeBrowserPool } from '@keeco/shared/host/nativeBrowserPool';
import { useNativeBrowser } from './useNativeBrowser';

let listeners: Array<(pages: NativeBrowserPage[]) => void>;
let pages: NativeBrowserPage[];
let dispose: () => void;
const present = vi.fn(
  async (input: { token: string; viewport: { width: number; height: number } | null }) => {
    const id = input.token.split(':')[1]!;
    const page = pages.find((entry) => entry.resourceId === id)!;
    if (page) {
      page.presented = !!input.viewport;
      page.expiresAt = Date.now() + 10_000;
      for (const listener of listeners) listener([...pages]);
    }
    return !!page;
  }
);
function Surface({
  enabled = true,
  resource = 'resource',
  token = 'controller'
}: {
  enabled?: boolean;
  resource?: string;
  token?: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const native = useNativeBrowser(ref, resource, token, enabled);
  return (
    <div ref={ref} data-testid="surface" data-ready={native.ready}>
      {native.error}
    </div>
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  listeners = [];
  pages = [];
  present.mockClear();
  vi.stubGlobal('keecoHost', {
    version: 1,
    getStatus: vi.fn(),
    onStatus: vi.fn(),
    nativeBrowser: {
      kind: 'webview',
      present,
      pages: async () => pages,
      onPages: (listener: (pages: NativeBrowserPage[]) => void) => {
        listeners.push(listener);
        return () => {
          listeners = listeners.filter((entry) => entry !== listener);
        };
      }
    }
  });
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => setTimeout(callback, 16))
  );
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 20,
    y: 30,
    left: 20,
    top: 30,
    right: 620,
    bottom: 430,
    width: 600,
    height: 400
  } as DOMRect);
  vi.spyOn(interactionsApi, 'nativePresentation').mockImplementation(async (resource, token) => {
    if (!pages.some((page) => page.resourceId === resource))
      pages.push({
        id: resource,
        resourceId: resource,
        partition: 'fixture',
        src: 'about:blank',
        width: 600,
        height: 400,
        presented: false,
        interactive: !!token,
        expiresAt: Date.now() + 10_000
      });
    return {
      grant: { token: 'native:' + resource, interactive: !!token, expiresAt: Date.now() + 10_000 }
    };
  });
  const pool = document.createElement('div');
  document.body.append(pool);
  const unmount = mountNativeBrowserPool(pool);
  dispose = () => {
    unmount();
    pool.remove();
  };
});
afterEach(() => {
  cleanup();
  dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(32);
  });

it('only tracks geometry while a live page is presented in the visible window', async () => {
  await settle();
  expect(requestAnimationFrame).not.toHaveBeenCalled();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const view = render(<Surface />);
  await settle();
  const frame = vi.mocked(requestAnimationFrame);
  expect(frame).toHaveBeenCalled();
  hidden.mockReturnValue(true);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  frame.mockClear();
  await settle();
  expect(frame).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await settle();
  expect(frame).toHaveBeenCalled();
  view.unmount();
  frame.mockClear();
  await settle();
  expect(frame).not.toHaveBeenCalled();
});

it('keeps the same webview through menus, splitters and tab switches without a screenshot fallback', async () => {
  const view = render(<Surface />);
  await settle();
  const guest = document.querySelector('webview');
  expect(guest).not.toBeNull();
  expect(view.getByTestId('surface').dataset.ready).toBe('true');
  expect(present).toHaveBeenLastCalledWith({
    token: 'native:resource',
    viewport: { width: 600, height: 400 }
  });
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  document.body.append(menu);
  await settle();
  expect(view.getByTestId('surface').dataset.ready).toBe('true');
  expect(document.querySelector('webview')).toBe(guest);
  menu.remove();
  view.rerender(<Surface enabled={false} />);
  await settle();
  expect(guest?.isConnected).toBe(true);
  expect(present).toHaveBeenLastCalledWith({ token: 'native:resource', viewport: null });
  view.rerender(<Surface />);
  await settle();
  expect(document.querySelector('webview')).toBe(guest);
  expect(view.getByTestId('surface').dataset.ready).toBe('true');
});

it('reports a native host failure and does not request image streaming', async () => {
  vi.spyOn(interactionsApi, 'nativePresentation').mockRejectedValue(
    new Error('native connection failed')
  );
  const streaming = vi.spyOn(interactionsApi, 'view');
  const view = render(<Surface />);
  await settle();
  expect(view.getByText('native connection failed')).toBeTruthy();
  expect(document.querySelector('img, canvas')).toBeNull();
  expect(streaming).not.toHaveBeenCalled();
});

it('requires the webview host and scopes grants to the current controller', async () => {
  const view = render(<Surface token={null} />);
  await settle();
  expect(interactionsApi.nativePresentation).toHaveBeenLastCalledWith('resource', undefined);
  view.rerender(<Surface resource="other" />);
  await settle();
  expect(interactionsApi.nativePresentation).toHaveBeenLastCalledWith('other', 'controller');
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  view.rerender(<Surface resource="third" />);
  await settle();
  expect(view.getByText('桌面浏览器未就绪，请重启 KeeCo 开发版。')).toBeTruthy();
});
