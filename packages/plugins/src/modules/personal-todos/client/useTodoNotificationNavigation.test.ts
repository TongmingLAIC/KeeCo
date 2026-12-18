import { act, cleanup, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useTodoNotificationNavigation } from './useTodoNotificationNavigation';

const { navigate, command } = vi.hoisted(() => ({ navigate: vi.fn(), command: vi.fn() }));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('@keeco/shared/api', () => ({ apiCommand: command }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

it('handles notification taps during startup through the owner-checked read, and sleeps while hidden', async () => {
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
  const route = '/?homeView=todos&todoId=019b29f6-f666-73fb-8f54-219ba29badc2';
  command
    .mockResolvedValueOnce({ route: null })
    .mockResolvedValueOnce({ route })
    .mockResolvedValue({ route: null });
  const { unmount } = renderHook(useTodoNotificationNavigation);
  emit({ kind: 'todo.opened', route: '/elsewhere' });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(command).toHaveBeenCalledTimes(2);
  expect(command).toHaveBeenLastCalledWith('/api/v1/personal-todos/reminders/open', {});
  expect(navigate).toHaveBeenCalledExactlyOnceWith(route);
  emit({ kind: 'session.changed' });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(command).toHaveBeenCalledTimes(2);
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  fireEvent(document, new Event('visibilitychange'));
  emit({ kind: 'todo.opened' });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(command).toHaveBeenCalledTimes(2);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  await act(async () => fireEvent(document, new Event('visibilitychange')));
  expect(command).toHaveBeenCalledTimes(3);
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'keeps polling when change hints are unavailable (advertised=%s)',
  async (changeHints) => {
    vi.useFakeTimers();
    vi.stubGlobal('__keecoNativeBridge', {
      request: vi.fn(),
      changeHints,
      onEvent: () => {
        throw new Error('unavailable');
      }
    });
    command.mockResolvedValue({ route: null });
    renderHook(useTodoNotificationNavigation);
    await act(async () => vi.advanceTimersByTimeAsync(5001));
    expect(command).toHaveBeenCalledTimes(2);
  }
);
