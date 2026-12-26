import { afterEach, expect, it, vi } from 'vitest';
import { withRequestDeadline } from './requestDeadline';

afterEach(() => {
  vi.useRealTimers();
});

it('names a request deadline in the UI language instead of leaking the English DOMException message', async () => {
  vi.useFakeTimers();
  const pending = withRequestDeadline(undefined, 15000, () => new Promise(() => {}));
  const rejected = pending.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(15000);
  const error = await rejected;
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe('TimeoutError');
  expect((error as DOMException).message).toBe('请求超时，请重试。');
  expect((error as DOMException).message).not.toContain('Request deadline exceeded');
});

it('forwards a caller abort reason unchanged', async () => {
  const controller = new AbortController();
  const pending = withRequestDeadline(
    controller.signal,
    15000,
    (signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
  );
  const rejected = pending.catch((error: unknown) => error);
  controller.abort(new DOMException('unmounted', 'AbortError'));
  const error = await rejected;
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe('AbortError');
  expect((error as DOMException).message).toBe('unmounted');
});
