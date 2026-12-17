import { afterEach, expect, it, vi } from 'vitest';
import { pollWhileVisible } from './pollWhileVisible';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('suspends timers while hidden and never overlaps a slow check or restarts after disposal', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const check = vi.fn((_signal: AbortSignal) => pending);
  const stop = pollWhileVisible(check, 2000);
  visibility.mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(vi.getTimerCount()).toBe(0);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(8000);
  expect(check).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(2000);
  expect(check).toHaveBeenCalledTimes(2);
  stop();
  expect(check.mock.calls[0]![0].aborted).toBe(true);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(8000);
  expect(check).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
