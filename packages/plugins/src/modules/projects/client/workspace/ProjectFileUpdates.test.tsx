import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectFileUpdates } from './ProjectFileUpdates';
import { observeProjectFiles } from '@keeco/plugins/projects/client/projectApi';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  observeProjectFiles: vi.fn()
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
it('coalesces invalidation and reconciles after reconnect without treating failures as changes', async () => {
  vi.useFakeTimers();
  const listener = vi.fn();
  window.addEventListener('keeco-project-files-changed', listener);
  let revision = 'epoch:0';
  vi.mocked(observeProjectFiles).mockImplementation(async () => ({ state: 'watching', revision }));
  try {
    render(<ProjectFileUpdates projectId="p1" />);
    await flush();
    expect(listener).not.toHaveBeenCalled();
    revision = 'epoch:2';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toBe('p1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(listener).toHaveBeenCalledTimes(1);
    vi.mocked(observeProjectFiles).mockRejectedValueOnce(new Error('offline'));
    fireEvent(window, new Event('online'));
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(listener).toHaveBeenCalledTimes(2);
    // Unchanged observations back off (2s -> 4s -> 8s -> 15s), so the periodic
    // reconcile lands at the first poll past the 30s window rather than exactly at it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(listener).toHaveBeenCalledTimes(3);
  } finally {
    window.removeEventListener('keeco-project-files-changed', listener);
  }
});
it('aborts an old project request and prevents its late result from refreshing the new project', async () => {
  vi.useFakeTimers();
  let finish!: (value: Awaited<ReturnType<typeof observeProjectFiles>>) => void;
  let oldSignal: AbortSignal | undefined;
  vi.mocked(observeProjectFiles).mockImplementation((id, signal) => {
    if (id === 'old') {
      oldSignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
    return Promise.resolve({ state: 'watching', revision: 'new:0' });
  });
  const listener = vi.fn();
  window.addEventListener('keeco-project-files-changed', listener);
  try {
    const view = render(<ProjectFileUpdates projectId="old" />);
    fireEvent.focus(window);
    view.rerender(<ProjectFileUpdates projectId="new" />);
    await flush();
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => finish({ state: 'watching', revision: 'old:1' }));
    expect(listener).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keeco-project-files-changed', listener);
  }
});
it('pauses file-update polling while hidden and immediately reconciles when visible', async () => {
  vi.useFakeTimers();
  vi.mocked(observeProjectFiles).mockClear();
  const listener = vi.fn();
  window.addEventListener('keeco-project-files-changed', listener);
  vi.mocked(observeProjectFiles).mockResolvedValue({ state: 'watching', revision: 'epoch:0' });
  try {
    render(<ProjectFileUpdates projectId="p3" />);
    await flush();
    expect(observeProjectFiles).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await flush();
    expect(observeProjectFiles).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(3);
  } finally {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    window.removeEventListener('keeco-project-files-changed', listener);
  }
});

it('defers a change observed while hidden until a fresh observation on visibility return', async () => {
  vi.useFakeTimers();
  const observe = vi.mocked(observeProjectFiles).mockClear();
  let finishObservation!: (value: Awaited<ReturnType<typeof observeProjectFiles>>) => void;
  observe
    .mockResolvedValue({ state: 'watching', revision: 'epoch:1' })
    .mockResolvedValueOnce({ state: 'watching', revision: 'epoch:0' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishObservation = resolve;
        })
    );
  const listener = vi.fn();
  window.addEventListener('keeco-project-files-changed', listener);
  try {
    render(<ProjectFileUpdates projectId="p4" />);
    await flush();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(observe).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(observe.mock.calls[1]?.[1]?.aborted).toBe(true);
    await act(async () => finishObservation({ state: 'watching', revision: 'epoch:1' }));
    expect(listener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await flush();
    expect(observe).toHaveBeenCalledTimes(3);
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    window.removeEventListener('keeco-project-files-changed', listener);
  }
});

it('uses one forced observation for visibility return followed by focus', async () => {
  vi.useFakeTimers();
  const observation = { state: 'watching', revision: 'epoch:0' } as const;
  const observe = vi.mocked(observeProjectFiles).mockClear().mockResolvedValue(observation);
  let finishResume!: (value: Awaited<ReturnType<typeof observeProjectFiles>>) => void;
  const listener = vi.fn();
  window.addEventListener('keeco-project-files-changed', listener);
  try {
    render(<ProjectFileUpdates projectId="p5" />);
    await flush();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));

    observe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishResume = resolve;
        })
    );
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.focus(window);
    expect(observe).toHaveBeenCalledTimes(2);

    await act(async () => finishResume(observation));
    expect(observe).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(observe).toHaveBeenCalledTimes(3);
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    window.removeEventListener('keeco-project-files-changed', listener);
  }
});

it.each([
  { revision: 'epoch:0', staleRevision: 'epoch:0', forced: false },
  { revision: null, staleRevision: null, forced: false },
  { revision: 'epoch:0', staleRevision: 'epoch:1', forced: false },
  { revision: 'epoch:0', staleRevision: 'epoch:0', forced: true }
])(
  'reconciles only from the post-visible observation ($revision to $staleRevision, forced: $forced)',
  async ({ revision, staleRevision, forced }) => {
    vi.useFakeTimers();
    vi.mocked(observeProjectFiles).mockClear();
    let resolveFirst!: (value: Awaited<ReturnType<typeof observeProjectFiles>>) => void;
    let resolveFollowUp!: (value: Awaited<ReturnType<typeof observeProjectFiles>>) => void;
    vi.mocked(observeProjectFiles)
      .mockResolvedValueOnce({ state: 'watching', revision })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFollowUp = resolve;
          })
      );
    const listener = vi.fn();
    window.addEventListener('keeco-project-files-changed', listener);
    try {
      render(<ProjectFileUpdates projectId={`p6-${revision}-${staleRevision}-${forced}`} />);
      await flush();
      if (forced) fireEvent.focus(window);
      else await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(observeProjectFiles).toHaveBeenCalledTimes(2);

      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(vi.getTimerCount()).toBe(0);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      expect(observeProjectFiles).toHaveBeenCalledTimes(2);

      await act(async () => resolveFirst({ state: 'watching', revision: staleRevision }));
      expect(observeProjectFiles).toHaveBeenCalledTimes(3);
      expect(listener).not.toHaveBeenCalled();

      await act(async () => resolveFollowUp({ state: 'watching', revision: staleRevision }));
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      window.removeEventListener('keeco-project-files-changed', listener);
    }
  }
);

it('backs off while observations repeat and returns to the fast cadence on a change', async () => {
  vi.useFakeTimers();
  let revision = 'epoch:0';
  vi.mocked(observeProjectFiles).mockClear();
  vi.mocked(observeProjectFiles).mockImplementation(async () => ({ state: 'watching', revision }));
  try {
    render(<ProjectFileUpdates projectId="p7" />);
    await flush();
    expect(observeProjectFiles).toHaveBeenCalledTimes(1);
    // Unchanged passes double the delay: polls land at 2s, 6s, 14s, 29s...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(4);
    // A change returns to the fast 2s poll.
    revision = 'epoch:1';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
  }
});

it('skips the immediate first poll after a fresh remount of the same project', async () => {
  vi.useFakeTimers();
  vi.mocked(observeProjectFiles).mockClear();
  vi.mocked(observeProjectFiles).mockResolvedValue({ state: 'watching', revision: 'epoch:0' });
  try {
    const view = render(<ProjectFileUpdates projectId="p8" />);
    await flush();
    expect(observeProjectFiles).toHaveBeenCalledTimes(1);
    view.unmount();
    render(<ProjectFileUpdates projectId="p8" />);
    await flush();
    expect(observeProjectFiles).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(observeProjectFiles).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
