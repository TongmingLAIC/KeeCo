import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { probeBrowserEnvironment } from '../apps/desktop/src/backend-supervisor.js';

const workers: EventEmitter[] = [];
const terminate = vi.fn(() => new Promise<number>(() => {}));
const unref = vi.fn();
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor() {
      super();
      workers.push(this);
    }
    terminate = terminate;
    unref = unref;
  }
}));
vi.mock('node:module', async (original) => ({
  ...(await original<typeof import('node:module')>()),
  createRequire: vi.fn(() => {
    throw Error('browser_not_installed');
  })
}));

afterEach(() => {
  workers.length = 0;
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  [120_000, 3000],
  [250, 250]
])(
  'does not await a stalled worker or retry its filesystem lookup with a %i ms startup budget',
  async (budget, deadline) => {
    vi.useFakeTimers();
    const done = vi.fn();
    void probeBrowserEnvironment('/fixture/backend.js', budget).then(done);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith({});
    expect(terminate).toHaveBeenCalledOnce();
    expect(unref).toHaveBeenCalledOnce();
    workers.at(-1)!.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(createRequire).not.toHaveBeenCalled();
  }
);

it('cancels the deadline on a response and keeps the fallback for worker errors', async () => {
  vi.useFakeTimers();
  const resolved = probeBrowserEnvironment('/fixture/backend.js');
  workers.at(-1)!.emit('message', '/fixture/chromium');
  await expect(resolved).resolves.toEqual({ PLAYWRIGHT_BROWSERS_PATH: '/fixture/chromium' });
  expect(vi.getTimerCount()).toBe(0);
  const failed = probeBrowserEnvironment('/fixture/backend.js');
  workers.at(-1)!.emit('error', Error('worker_unavailable'));
  await expect(failed).resolves.toEqual({});
  expect(createRequire).toHaveBeenCalledWith('/fixture/backend.js');
  expect(vi.getTimerCount()).toBe(0);
  expect(terminate).not.toHaveBeenCalled();
});
