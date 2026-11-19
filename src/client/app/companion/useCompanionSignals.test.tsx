import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgendaSnapshot, RunningAgentsSnapshot } from '@keeco/contracts';
import { nearbyAgenda, runningSessionIds, useCompanionSignals } from './useCompanionSignals';

const api = vi.hoisted(() => ({ get: vi.fn(), pending: vi.fn() }));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get
}));
vi.mock('../desktop/homeDashboardData', async (original) => ({
  ...(await original<typeof import('../desktop/homeDashboardData')>()),
  loadHomeTodos: api.pending
}));
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.clearAllMocks();
  vi.useRealTimers();
});
function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  api.get.mockImplementation(async (path: string) =>
    path.includes('personal-companion')
      ? { companion: { sessionId: 'companion' }, handoffs: [{ id: 'active' }] }
      : path.includes('running-agents')
        ? { agents: [] }
        : path.includes('meeting-agenda')
          ? { sources: [], events: [] }
          : { todos: [] }
  );
  api.pending.mockResolvedValue({ todos: [], failed: 0, truncated: false });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}
it('counts owned running sessions once, excluding native-only and idle observations', () => {
  expect(
    runningSessionIds({
      agents: [
        {
          scope: 'keeco',
          sessions: [
            { sessionId: 'one', taskCount: 2 },
            { sessionId: 'one', taskCount: 1 },
            { sessionId: 'idle', taskCount: 0 }
          ]
        },
        {
          scope: 'local',
          sessions: [
            { nativeRef: 'external', taskCount: 3 },
            { sessionId: 'managed-external', taskCount: 1 }
          ]
        }
      ]
    } as RunningAgentsSnapshot)
  ).toEqual(['one', 'managed-external']);
});
it('only signals scheduled, enabled, timed events in the next 30 minutes', () => {
  const now = Date.parse('2026-10-26T10:00:00+08:00');
  const event = {
    id: 'near',
    sourceId: 'enabled',
    status: 'scheduled',
    title: 'Meeting',
    startsAt: new Date(now + 20 * 60_000).toISOString()
  };
  const snapshot = {
    sources: [{ id: 'enabled', enabled: true }],
    events: [
      { ...event, id: 'past', startsAt: new Date(now - 60_000).toISOString() },
      { ...event, id: 'disabled', sourceId: 'disabled' },
      { ...event, id: 'cancelled', status: 'cancelled' },
      { ...event, id: 'all-day', calendarDates: { start: '2026-10-26', end: '2026-10-27' } },
      event
    ]
  } as AgendaSnapshot;
  expect(nearbyAgenda(snapshot, now)?.id).toBe('near');
  expect(
    nearbyAgenda(
      { ...snapshot, events: snapshot.events.filter((item) => item.id === 'near') },
      now - 31 * 60_000
    )
  ).toBeUndefined();
});
it('establishes a baseline, signals new todos once, and clears identity-scoped signals on logout', async () => {
  const { client, wrapper } = setup();
  const { result, rerender } = renderHook(
    ({ actor, enabled }) => useCompanionSignals(actor, enabled),
    {
      wrapper,
      initialProps: { actor: 'account-a', enabled: true }
    }
  );
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(result.current.newTodo).toBe(false);
  act(() =>
    client.setQueryData(['companion-signals', 'account-a', 'pending', ['active', 'companion']], {
      todos: [{ sessionId: 'companion', itemId: 'new' }]
    })
  );
  await waitFor(() => expect(result.current.newTodo).toBe(true));
  expect(result.current.todoCount).toBe(1);
  rerender({ actor: 'account-b', enabled: false });
  expect(result.current.newTodo).toBe(false);
  expect(result.current.todoCount).toBe(0);
  expect(result.current.runningIds).toEqual([]);
});
it('does not keep stale running or agenda signals after reads fail', async () => {
  const { client, wrapper } = setup();
  const { result } = renderHook(() => useCompanionSignals('account', true), { wrapper });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  act(() =>
    client.setQueryData(['companion-signals', 'account', 'running'], {
      agents: [
        {
          scope: 'keeco',
          sessions: [
            { sessionId: 'active', taskCount: 1 },
            { sessionId: 'unrelated', taskCount: 2 }
          ]
        }
      ]
    })
  );
  await waitFor(() => expect(result.current.runningIds).toEqual(['active']));
  api.get.mockRejectedValue(new Error('revoked'));
  await act(() => result.current.retry());
  await waitFor(() => {
    expect(result.current.runningIds).toEqual([]);
    expect(result.current.next).toBeUndefined();
    expect(result.current.unavailable).toBe(true);
  });
});

it('keeps unread todo counts after the pulse ends, clears completed items and acknowledges the rest', async () => {
  const { client, wrapper } = setup();
  const { result } = renderHook(() => useCompanionSignals('account', true), { wrapper });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await act(async () => {
      client.setQueryData(['companion-signals', 'account', 'pending', ['active', 'companion']], {
        todos: [
          { sessionId: 'companion', itemId: 'one' },
          { sessionId: 'companion', itemId: 'two' }
        ]
      });
      // The query client batches watcher notifications through a zero timer;
      // with faked timers that beat needs an explicit tick.
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.newTodoCount).toBe(2);
    expect(result.current.todoPulse).toBe(true);
    // Moving the wall clock back during the pulse must not extend the animation.
    act(() => {
      vi.setSystemTime(Date.now() - 60_000);
      vi.advanceTimersByTime(8_000);
    });
    expect(result.current.todoPulse).toBe(false);
    expect(result.current.newTodo).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  await act(async () => {
    client.setQueryData(['companion-signals', 'account', 'pending', ['active', 'companion']], {
      todos: [{ sessionId: 'companion', itemId: 'two' }]
    });
  });
  await waitFor(() => expect(result.current.newTodoCount).toBe(1));
  act(() => result.current.acknowledgeTodos());
  expect(result.current.newTodo).toBe(false);
  expect(result.current.todoCount).toBe(1);
});

it('scopes attention reads to owned sessions and follows older pending pages', async () => {
  const { wrapper } = setup();
  api.pending.mockImplementation(async (cursor) => ({
    todos: cursor ? [{ sessionId: 'companion', itemId: 'older' }] : [],
    failed: 0,
    nextCursor: cursor ? null : 'older-page'
  }));
  const { result } = renderHook(() => useCompanionSignals('account-a', true), { wrapper });
  await waitFor(() => expect(result.current.todoCount).toBe(1));
  expect(api.pending).toHaveBeenCalledWith(undefined, expect.any(AbortSignal), [
    'companion',
    'active'
  ]);
  expect(api.pending).toHaveBeenCalledWith('older-page', expect.any(AbortSignal), [
    'companion',
    'active'
  ]);
});
