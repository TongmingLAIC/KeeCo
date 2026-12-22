import { useEffect, useRef } from 'react';

/** Coalesce a burst without postponing refresh indefinitely during streaming. */
export function useSessionEventRefresh(
  enabled: boolean,
  scope: string,
  eventHead: number | string | undefined,
  refresh: () => unknown,
  fetching = false
) {
  const latest = useRef({ refresh, fetching });
  latest.current = { refresh, fetching };
  const schedule = useRef<(changed: boolean) => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    const flush = () => {
      if (!pending || timer || latest.current.fetching || document.visibilityState === 'hidden')
        return;
      timer = setTimeout(() => {
        timer = undefined;
        if (latest.current.fetching || document.visibilityState === 'hidden') return;
        pending = false;
        void latest.current.refresh();
      }, 500);
    };
    schedule.current = (changed) => {
      pending ||= changed;
      flush();
    };
    document.addEventListener('visibilitychange', flush);
    return () => {
      clearTimeout(timer);
      schedule.current = () => {};
      document.removeEventListener('visibilitychange', flush);
    };
  }, [enabled, scope]);
  const previous = useRef({ scope, eventHead, enabled });
  useEffect(() => {
    const changed =
      previous.current.enabled &&
      previous.current.scope === scope &&
      previous.current.eventHead !== eventHead;
    previous.current = { scope, eventHead, enabled };
    // A refetch during the first read would reuse that same, possibly stale, response.
    if (enabled && (changed || !fetching)) schedule.current(changed);
  }, [enabled, scope, eventHead, fetching]);
}
