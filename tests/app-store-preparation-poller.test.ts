import { afterEach, expect, it, vi } from 'vitest';
import { ResourcePreparationPoller } from '../packages/plugin-platform/dist/composition/resource-preparation-poller.js';
afterEach(() => vi.useRealTimers());
it('starts promptly, bounds idle scans and discovers later work without overlapping', async () => {
  vi.useFakeTimers();
  const work = vi.fn(async () => {});
  const poller = new ResourcePreparationPoller(work);
  try {
    poller.start();
    poller.start();
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5500);
    expect(work).toHaveBeenCalledTimes(9);
    const before = work.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(work).toHaveBeenCalledTimes(before + 1);
  } finally {
    poller.dispose();
  }
  await vi.advanceTimersByTimeAsync(10000);
  expect(work).toHaveBeenCalledTimes(10);
});
it('waits for the active scan and does not rearm after disposal during an await', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const work = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  const poller = new ResourcePreparationPoller(work);
  poller.start();
  await vi.advanceTimersByTimeAsync(10000);
  expect(work).toHaveBeenCalledTimes(1);
  poller.dispose();
  release();
  await vi.advanceTimersByTimeAsync(10000);
  expect(work).toHaveBeenCalledTimes(1);
});
it('continues discovery after a failed scan', async () => {
  vi.useFakeTimers();
  const work = vi
    .fn()
    .mockRejectedValueOnce(new Error('host unavailable'))
    .mockResolvedValue(undefined);
  const poller = new ResourcePreparationPoller(work);
  try {
    poller.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(work).toHaveBeenCalledTimes(2);
  } finally {
    poller.dispose();
  }
});
