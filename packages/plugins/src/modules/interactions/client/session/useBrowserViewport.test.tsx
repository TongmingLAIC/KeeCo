import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { useBrowserViewport } from './useBrowserViewport';

let resize: () => void;
let width = 700;
let height = 900;
const onError = vi.fn();
function Surface({
  enabled = true,
  token = 'controller'
}: {
  enabled?: boolean;
  token?: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useBrowserViewport(ref, 'browser-resource', token, enabled, onError);
  return <div ref={ref} />;
}

beforeEach(() => {
  vi.useFakeTimers();
  width = 700;
  height = 900;
  onError.mockReset();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('devicePixelRatio', 2);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ width, height }) as DOMRect
  );
  vi.spyOn(interactionsApi, 'resizeViewport').mockResolvedValue({ resized: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

it('uses both content dimensions and pixel density, coalesces resize, and ignores hidden geometry', async () => {
  render(<Surface />);
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenLastCalledWith(
    'browser-resource',
    { width: 700, height: 900, deviceScaleFactor: 2 },
    'controller'
  );
  width = 800;
  resize();
  width = 960;
  height = 640;
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(2);
  expect(interactionsApi.resizeViewport).toHaveBeenLastCalledWith(
    'browser-resource',
    { width: 960, height: 640, deviceScaleFactor: 2 },
    'controller'
  );
  resize();
  await settle();
  width = height = 0;
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(2);
});

it('leaves observer and inactive tabs read-only and resumes measurement on activation', async () => {
  const view = render(<Surface token={null} />);
  await settle();
  expect(interactionsApi.resizeViewport).not.toHaveBeenCalled();
  view.rerender(<Surface enabled={false} />);
  await settle();
  expect(interactionsApi.resizeViewport).not.toHaveBeenCalled();
  view.rerender(<Surface />);
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(1);
  view.unmount();
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(1);
});

it('serializes requests and delivers only the latest size after a slow resize', async () => {
  let finish!: (result: { resized: boolean }) => void;
  vi.mocked(interactionsApi.resizeViewport).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  render(<Surface />);
  await settle();
  width = 800;
  resize();
  await settle();
  width = 1000;
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish({ resized: true });
  });
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(2);
  expect(interactionsApi.resizeViewport).toHaveBeenLastCalledWith(
    'browser-resource',
    { width: 1000, height: 900, deviceScaleFactor: 2 },
    'controller'
  );
});

it('surfaces resize failure and retries after a new measurement', async () => {
  vi.mocked(interactionsApi.resizeViewport).mockRejectedValueOnce(new Error('连接已断开'));
  render(<Surface />);
  await settle();
  expect(onError).toHaveBeenCalledWith('连接已断开');
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(2);
});

it('lets the foreground window size the page and remeasures when focus returns', async () => {
  render(<Surface />);
  await settle();
  act(() => window.dispatchEvent(new Event('blur')));
  width = 820;
  resize();
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenCalledTimes(1);
  act(() => window.dispatchEvent(new Event('focus')));
  await settle();
  expect(interactionsApi.resizeViewport).toHaveBeenLastCalledWith(
    'browser-resource',
    { width: 820, height, deviceScaleFactor: 2 },
    'controller'
  );
});
