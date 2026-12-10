import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '@keeco/shared/api';

const cadences = { running: 5_000, agenda: 30_000, 'personal-todos': 30_000, pending: 30_000 };
type Source = keyof typeof cadences;
const dashboardSources = Object.keys(cadences) as Source[];

/** Only revalidates existing, authorized read queries. Never invokes a model. */
export function useHomeRefresh(identity: string, enabled: boolean, onlySource?: Source) {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    const sources = onlySource ? [onlySource] : dashboardSources;
    const pending = new Set<Source>();
    const schedule = new Map(
      sources.map((source) => [
        source,
        {
          due: Date.now() + cadences[source],
          failures: 0
        }
      ])
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let firstEvent: number | undefined;
    let disposed = false;
    const available = () => document.visibilityState !== 'hidden' && navigator.onLine;
    const belongs = (key: readonly unknown[]) => key[0] === 'home-dashboard' && key[1] === identity;
    const sourceOf = (key: readonly unknown[]) =>
      belongs(key) && sources.includes(key[2] as Source) ? (key[2] as Source) : undefined;
    const drain = () => {
      timer = undefined;
      firstEvent = undefined;
      if (disposed || !available()) return;
      for (const source of sources) {
        const state = schedule.get(source)!;
        if (!pending.has(source) && Date.now() < state.due) continue;
        const predicate = (query: { queryKey: readonly unknown[] }) =>
          sourceOf(query.queryKey) === source;
        if (client.isFetching({ predicate })) continue;
        pending.delete(source);
        // Completion sets the next deadline. A slow read is never canceled by
        // another tick, and repeated events remain coalesced while it runs.
        state.due = Date.now() + cadences[source];
        void client.invalidateQueries({ predicate }, { cancelRefetch: false });
      }
    };
    const request = (changed: readonly Source[] = sources) => {
      changed.forEach((source) => {
        if (schedule.has(source)) pending.add(source);
      });
      if (!pending.size || !available()) return;
      firstEvent ??= Date.now();
      clearTimeout(timer);
      timer = setTimeout(drain, Math.min(250, Math.max(0, firstEvent + 2_000 - Date.now())));
    };
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      const source = sourceOf(event.query.queryKey);
      if (!source) return;
      const state = schedule.get(source)!;
      if (event.action.type === 'success') {
        state.failures = 0;
        state.due = Date.now() + cadences[source];
      } else if (event.action.type === 'error') {
        state.failures++;
        state.due =
          Date.now() + Math.min(300_000, cadences[source] * 2 ** Math.min(state.failures, 6));
        // A previously readable projection must disappear on revoked access.
        const error = event.query.state.error;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status))
          event.query.setState({ data: undefined });
      }
    });
    const changed = () => request();
    const sessions = () => request(['running', 'pending']);
    const todos = () => request(['personal-todos']);
    const resumed = () => {
      if (available()) request();
    };
    const paused = () => {
      clearTimeout(timer);
      timer = undefined;
      firstEvent = undefined;
    };
    const visibility = () => (available() ? resumed() : paused());
    const interval = setInterval(() => {
      // Do not let the fallback timer cut short the event merge window.
      if (!timer) drain();
    }, 1_000);
    window.addEventListener('keeco-projects-changed', changed);
    window.addEventListener('keeco-session-metadata-changed', sessions);
    window.addEventListener('keeco-personal-todos-changed', todos);
    window.addEventListener('online', resumed);
    window.addEventListener('offline', paused);
    window.addEventListener('focus', resumed);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearInterval(interval);
      unsubscribe();
      window.removeEventListener('keeco-projects-changed', changed);
      window.removeEventListener('keeco-session-metadata-changed', sessions);
      window.removeEventListener('keeco-personal-todos-changed', todos);
      window.removeEventListener('online', resumed);
      window.removeEventListener('offline', paused);
      window.removeEventListener('focus', resumed);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [client, identity, enabled, onlySource]);
}
