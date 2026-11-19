import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api';
import type { AgendaSnapshot, RunningAgentsSnapshot } from '@keeco/contracts';
import { loadHomeTodos, upcomingHomeAgenda } from '../desktop/homeDashboardData';

export function runningSessionIds(snapshot: RunningAgentsSnapshot | undefined): string[] {
  return [
    ...new Set(
      snapshot?.agents
        .flatMap((agent) => agent.sessions)
        .filter((session) => session.sessionId && session.taskCount > 0)
        .map((session) => session.sessionId!) ?? []
    )
  ];
}

export function nearbyAgenda(snapshot: AgendaSnapshot | undefined, now: number) {
  return (
    snapshot &&
    upcomingHomeAgenda(snapshot, new Date(now)).find((event) => {
      if (event.calendarDates || !event.startsAt) return false;
      const remaining = Date.parse(event.startsAt) - now;
      return remaining >= 0 && remaining <= 30 * 60_000;
    })
  );
}

/** Authorized observations only: no session creation, model calls, or background mutations. */
export function useCompanionSignals(actor: string, enabled: boolean) {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  enabled = enabled && visible;
  const [notice, setNotice] = useState<{ actor: string; until: number; ids: string[] }>({
    actor,
    until: 0,
    ids: []
  });
  const observed = useRef<{ actor: string; manual?: Set<string>; pending?: Set<string> }>({
    actor
  });
  const defaults = { enabled, retry: false as const, refetchIntervalInBackground: false };
  const companion = useQuery({
    ...defaults,
    queryKey: ['companion-signals', actor, 'identity'],
    queryFn: ({ signal }) =>
      apiGet<{ companion: { sessionId: string } | null; handoffs: { id: string }[] }>(
        '/api/v1/personal-companion',
        { signal }
      ),
    refetchInterval: 30_000
  });
  const ownedSessions = new Set(
    companion.isSuccess
      ? [
          companion.data.companion?.sessionId,
          ...companion.data.handoffs.map((item) => item.id)
        ].filter(Boolean)
      : []
  );
  const running = useQuery({
    ...defaults,
    enabled: enabled && ownedSessions.size > 0,
    queryKey: ['companion-signals', actor, 'running'],
    queryFn: ({ signal }) =>
      apiGet<RunningAgentsSnapshot>('/api/v1/running-agents', {
        signal,
        query: { includeNative: '0' }
      }),
    refetchInterval: 5_000
  });
  const pending = useQuery({
    ...defaults,
    enabled: enabled && ownedSessions.size > 0,
    queryKey: ['companion-signals', actor, 'pending', [...ownedSessions].sort()],
    queryFn: async ({ signal }) => {
      const ids = [...ownedSessions] as string[];
      const todos: Awaited<ReturnType<typeof loadHomeTodos>>['todos'] = [];
      let failed = 0;
      for (let offset = 0; offset < ids.length; offset += 200) {
        let cursor: string | undefined;
        do {
          const page = await loadHomeTodos(cursor, signal, ids.slice(offset, offset + 200));
          todos.push(...page.todos);
          failed += page.failed;
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
      }
      return { todos, failed };
    },
    refetchInterval: 30_000
  });
  const ownedPending =
    pending.data?.todos.filter((todo) => ownedSessions.has(todo.sessionId)) ?? [];
  const pulseUntil = enabled && notice.actor === actor && notice.ids.length ? notice.until : 0;
  useEffect(() => {
    if (!pulseUntil) return;
    const timer = window.setTimeout(
      () => {
        setNotice((current) =>
          current.actor === actor && current.until === pulseUntil
            ? { ...current, until: 0 }
            : current
        );
      },
      Math.max(0, pulseUntil - Date.now())
    );
    return () => clearTimeout(timer);
  }, [actor, pulseUntil]);
  useEffect(() => {
    if (!enabled) return;
    if (observed.current.actor !== actor) observed.current = { actor };
    const added: string[] = [];
    const active = new Set<string>();
    const observe = (source: 'manual' | 'pending', ids: string[]) => {
      const before = observed.current[source];
      for (const id of ids) {
        active.add(`${source}:${id}`);
        // The first successful read is a baseline, not a new notification.
        if (before && !before.has(id)) added.push(`${source}:${id}`);
      }
      observed.current[source] = new Set(ids);
    };
    if (pending.isSuccess && companion.isSuccess)
      observe(
        'pending',
        ownedPending.map((todo) => `${todo.sessionId}:${todo.itemId}`)
      );
    setNotice((previous) => {
      const ids =
        previous.actor === actor
          ? previous.ids.filter((id) => active.has(id) || !pending.isSuccess)
          : [];
      const next = [...new Set([...ids, ...added])];
      if (previous.actor === actor && next.join('|') === previous.ids.join('|')) return previous;
      return { actor, ids: next, until: added.length ? Date.now() + 8_000 : previous.until };
    });
  }, [actor, enabled, companion.data, companion.isSuccess, pending.data, pending.isSuccess]);
  const runningIds =
    enabled && companion.isSuccess && running.isSuccess
      ? runningSessionIds(running.data).filter((id) => ownedSessions.has(id))
      : [];
  const todoCount = enabled && companion.isSuccess && pending.isSuccess ? ownedPending.length : 0;
  return {
    visible: enabled,
    sessionIds: [...ownedSessions],
    loading:
      enabled &&
      (companion.isPending ||
        (ownedSessions.size > 0 && [running, pending].some((query) => query.isPending))),
    runningReady: enabled && companion.isSuccess && (!ownedSessions.size || running.isSuccess),
    todosReady:
      enabled &&
      companion.isSuccess &&
      (!ownedSessions.size || (pending.isSuccess && !pending.data.failed)),
    observedAt: running.isSuccess ? running.dataUpdatedAt : 0,
    runningIds,
    next: undefined,
    todoCount,
    newTodo: enabled && notice.actor === actor && notice.ids.length > 0 && todoCount > 0,
    newTodoCount: enabled && notice.actor === actor ? notice.ids.length : 0,
    todoPulse: pulseUntil > Date.now(),
    acknowledgeTodos: () => setNotice({ actor, until: 0, ids: [] }),
    partialTodos: !!(pending.isError || pending.data?.failed),
    unavailable:
      enabled &&
      ([companion, running, pending].some((query) => query.isError) || !!pending.data?.failed),
    retry: () => Promise.all([companion.refetch(), running.refetch(), pending.refetch()])
  };
}
