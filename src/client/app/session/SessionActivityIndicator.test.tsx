import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { startTransition, Suspense } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import {
  liveSessionActivity,
  useWaitingSessions,
  SessionActivityProvider,
  SessionActivityIndicator
} from './SessionActivityIndicator';
const list = vi.hoisted(() => vi.fn());
vi.mock('./sessionApi', () => ({ listSessions: list }));
vi.mock('@keeco/components/basic/ProductStatus', async (importOriginal) => {
  const original = await importOriginal<typeof import('@keeco/components/basic/ProductStatus')>();
  return {
    ...original,
    productStatusPresentation: vi.fn(original.productStatusPresentation)
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(productStatusPresentation).mockClear();
  list.mockReset();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
it('clears settled runs instead of labeling every run object as running', () => {
  expect(liveSessionActivity({ status: 'running' })).toBe('running');
  expect(liveSessionActivity({ status: 'waiting' })).toBe('waiting');
  for (const status of ['succeeded', 'failed', 'cancelled', 'unknown'])
    expect(liveSessionActivity({ status })).toBeNull();
});
it('backs off an idle native roster and wakes on changes and submissions, ignoring previews', async () => {
  vi.useFakeTimers();
  let emit!: (event: unknown) => void;
  const stop = vi.fn();
  vi.stubGlobal('__keecoNativeBridge', {
    request: vi.fn(),
    changeHints: true,
    onEvent(listener: typeof emit) {
      emit = listener;
      return stop;
    }
  });
  list.mockResolvedValue({ sessions: [] });
  const view = render(
    <SessionActivityProvider active={null} enabled>
      <SessionActivityIndicator sessionId="bg" />
    </SessionActivityProvider>
  );
  await act(async () => {});
  emit({ kind: 'session.preview' });
  await act(async () => vi.advanceTimersByTimeAsync(59_999));
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(list).toHaveBeenCalledTimes(2);

  list.mockResolvedValue({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] });
  emit({ kind: 'session.changed' });
  emit({ kind: 'session.changed' });
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(list).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();
  let finishRead!: (page: { sessions: [] }) => void;
  list.mockImplementationOnce(() => new Promise((resolve) => (finishRead = resolve)));
  emit({ kind: 'session.changed' });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(list).toHaveBeenCalledTimes(4);
  // Another run begins just as the last active read is about to return empty.
  emit({ kind: 'session.changed' });
  await act(async () => finishRead({ sessions: [] }));
  expect(screen.queryByRole('img')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();
  await act(async () => fireEvent(window, new Event('keeco:mobile-session-changed')));
  expect(list).toHaveBeenCalledTimes(6);
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
});
it('updates the active row immediately and reconciles background rows from the live roster', async () => {
  vi.useFakeTimers();
  list.mockResolvedValue({ sessions: [{ id: 'background', liveRun: { status: 'running' } }] });
  const children = (
    <>
      <SessionActivityIndicator sessionId="active" />
      <SessionActivityIndicator sessionId="background" />
    </>
  );
  const view = render(
    <SessionActivityProvider active={{ id: 'active', activity: 'waiting' }} enabled>
      {children}
    </SessionActivityProvider>
  );
  await act(async () => {});
  expect(screen.getByRole('img', { name: '等你确认' })).toBeTruthy();
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();
  list.mockResolvedValue({ sessions: [] });
  view.rerender(
    <SessionActivityProvider active={{ id: 'active', activity: null }} enabled>
      {children}
    </SessionActivityProvider>
  );
  expect(screen.queryByRole('img', { name: '等你确认' })).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.queryByRole('img', { name: '进行中' })).toBeNull();
});

it('pauses 5s roster polling while hidden and immediately refreshes when visible', async () => {
  vi.useFakeTimers();
  list.mockResolvedValue({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] });
  render(
    <SessionActivityProvider active={null} enabled>
      <SessionActivityIndicator sessionId="bg" />
    </SessionActivityProvider>
  );
  await act(async () => {});
  expect(list).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20000);
  });
  expect(list).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => {});
  expect(list).toHaveBeenCalledTimes(2);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(list).toHaveBeenCalledTimes(3);
});

it('preserves activity map stability and skips child re-renders when roster and active state are unchanged', async () => {
  vi.useFakeTimers();
  list.mockResolvedValue({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] });
  const children = (
    <>
      <SessionActivityIndicator sessionId="active" />
      <SessionActivityIndicator sessionId="bg" />
    </>
  );
  const view = render(
    <SessionActivityProvider active={{ id: 'active', activity: 'waiting' }} enabled>
      {children}
    </SessionActivityProvider>
  );
  await act(async () => {});
  expect(vi.mocked(productStatusPresentation)).toHaveBeenCalledTimes(3);
  vi.mocked(productStatusPresentation).mockClear();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(vi.mocked(productStatusPresentation)).not.toHaveBeenCalled();

  view.rerender(
    <SessionActivityProvider active={{ id: 'active', activity: 'waiting' }} enabled>
      {children}
    </SessionActivityProvider>
  );
  expect(vi.mocked(productStatusPresentation)).not.toHaveBeenCalled();

  view.rerender(
    <SessionActivityProvider active={{ id: 'active', activity: 'running' }} enabled>
      {children}
    </SessionActivityProvider>
  );
  expect(vi.mocked(productStatusPresentation)).toHaveBeenCalledTimes(2);
});

it('skips child re-renders when roster changes only for an active-overridden session', async () => {
  vi.useFakeTimers();
  list
    .mockResolvedValueOnce({
      sessions: [
        { id: 'active', liveRun: { status: 'running' } },
        { id: 'bg', liveRun: { status: 'running' } }
      ]
    })
    .mockResolvedValue({
      sessions: [
        { id: 'active', liveRun: { status: 'queued' } },
        { id: 'bg', liveRun: { status: 'running' } }
      ]
    });
  const children = (
    <>
      <SessionActivityIndicator sessionId="active" />
      <SessionActivityIndicator sessionId="bg" />
    </>
  );
  render(
    <SessionActivityProvider active={{ id: 'active', activity: 'waiting' }} enabled>
      {children}
    </SessionActivityProvider>
  );
  await act(async () => {});
  expect(list).toHaveBeenCalledTimes(1);
  expect(vi.mocked(productStatusPresentation)).toHaveBeenCalledTimes(3);
  vi.mocked(productStatusPresentation).mockClear();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(vi.mocked(productStatusPresentation)).not.toHaveBeenCalled();
});

it('queues an immediate roster refresh on settle when returning visible mid-flight', async () => {
  vi.useFakeTimers();
  let resolveFirst!: (value: { sessions: Array<{ id: string; liveRun: unknown }> }) => void;
  list
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
    )
    .mockResolvedValue({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] });

  render(
    <SessionActivityProvider active={null} enabled>
      <SessionActivityIndicator sessionId="bg" />
    </SessionActivityProvider>
  );
  expect(list).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  expect(list).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveFirst({ sessions: [] });
    await Promise.resolve();
  });
  expect(list).toHaveBeenCalledTimes(2);
});

it('does not fetch the next cursor or publish a partial roster if hidden during pagination', async () => {
  vi.useFakeTimers();
  type Page = { sessions: Array<{ id: string; liveRun: unknown }>; nextCursor?: string };
  let finishSecondPage!: (page: Page) => void;
  list
    .mockResolvedValueOnce({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] })
    .mockResolvedValueOnce({ sessions: [], nextCursor: 'page-2' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecondPage = resolve;
        })
    )
    .mockResolvedValue({ sessions: [] });

  render(
    <SessionActivityProvider active={null} enabled>
      <SessionActivityIndicator sessionId="bg" />
    </SessionActivityProvider>
  );
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(list).toHaveBeenLastCalledWith({
    runningOnly: true,
    limit: 100,
    cursor: 'page-2',
    signal: expect.any(AbortSignal)
  });
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => finishSecondPage({ sessions: [], nextCursor: 'page-3' }));
  expect(list).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();

  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  await act(async () => fireEvent(document, new Event('visibilitychange')));
  expect(list).toHaveBeenCalledTimes(4);
  expect(list).toHaveBeenLastCalledWith({
    runningOnly: true,
    limit: 100,
    cursor: undefined,
    signal: expect.any(AbortSignal)
  });
  expect(screen.queryByRole('img', { name: '进行中' })).toBeNull();
});

it('preserves the committed activity map across a suspended render', async () => {
  const pending = new Promise(() => {});
  const suspend = vi.fn(() => {
    throw pending;
  });
  const children = <SessionActivityIndicator sessionId="bg" />;
  list.mockResolvedValue({ sessions: [{ id: 'bg', liveRun: { status: 'running' } }] });
  const tree = (activity: 'running' | 'waiting' | null, blocked = false) => (
    <Suspense fallback="Loading">
      <SessionActivityProvider active={activity ? { id: 'bg', activity } : null} enabled>
        {children}
      </SessionActivityProvider>
      {blocked && <Suspend />}
    </Suspense>
  );
  function Suspend(): never {
    return suspend();
  }
  const view = render(tree('running'));
  await act(async () => {});
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();

  await act(async () => startTransition(() => view.rerender(tree('waiting', true))));
  expect(suspend).toHaveBeenCalled();
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();
  vi.mocked(productStatusPresentation).mockClear();

  view.rerender(tree(null));
  expect(screen.getByRole('img', { name: '进行中' })).toBeTruthy();
  expect(productStatusPresentation).not.toHaveBeenCalled();
});

it('combines waiting sessions across live pages and drops resolved or inaccessible entries', async () => {
  vi.useFakeTimers();
  const waiting = (id: string) => ({ id, liveRun: { status: 'waiting' } });
  list
    .mockResolvedValueOnce({ sessions: [waiting('one')], nextCursor: 'next' })
    .mockResolvedValueOnce({
      sessions: [waiting('two'), { id: 'busy', liveRun: { status: 'running' } }]
    })
    .mockRejectedValueOnce(new Error('no longer available'));
  function Preview() {
    const rows = useWaitingSessions();
    return <output>{rows === null ? 'unavailable' : rows?.map((row) => row.id).join(',')}</output>;
  }
  const tree = (resolved: boolean) => (
    <SessionActivityProvider active={resolved ? { id: 'one', activity: null } : null} enabled>
      <Preview />
    </SessionActivityProvider>
  );
  const view = render(tree(false));
  await act(async () => {});
  expect(screen.getByText('one,two')).toBeTruthy();
  view.rerender(tree(true));
  view.rerender(tree(false));
  expect(screen.getByText('two')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText('unavailable')).toBeTruthy();
});
