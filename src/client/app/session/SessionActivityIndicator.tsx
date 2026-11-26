import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { CircleHelp, Clock3, Loader2 } from 'lucide-react';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { listSessions } from './sessionApi';

export type SessionActivityState = 'running' | 'waiting' | 'queued';
export interface ActiveSessionActivity {
  id: string;
  projectId?: string | null;
  activity?: SessionActivityState | null;
}
export function liveSessionActivity(run: unknown): SessionActivityState | null {
  if (!run || typeof run !== 'object' || !('status' in run)) return null;
  if (run.status === 'running') return 'running';
  if (run.status === 'queued' || run.status === 'pending') return 'queued';
  if (run.status === 'waiting') return 'waiting';
  return null;
}
const ActivityContext = createContext<ReadonlyMap<string, SessionActivityState>>(new Map());

function sameActivityMap(
  left: ReadonlyMap<string, SessionActivityState>,
  right: ReadonlyMap<string, SessionActivityState>
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [id, state] of left) {
    if (right.get(id) !== state) return false;
  }
  return true;
}

/** The active conversation streams immediately; other rows use the authorized live-run roster. */
export function SessionActivityProvider({
  active,
  enabled,
  children
}: {
  active: ActiveSessionActivity | null;
  enabled: boolean;
  children: ReactNode;
}) {
  const [roster, setRoster] = useState<ReadonlyMap<string, SessionActivityState>>(new Map());
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let refreshAfterFlight = false;
    const isHidden = () => document.visibilityState === 'hidden';
    const refresh = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || refreshing || isHidden()) return;
      refreshing = true;
      refreshAfterFlight = false;
      try {
        const next = new Map<string, SessionActivityState>();
        let cursor: string | undefined;
        do {
          if (cancelled || isHidden()) return;
          const page = await listSessions({ runningOnly: true, limit: 100, cursor });
          if (cancelled || isHidden() || refreshAfterFlight) return;
          for (const session of page.sessions) {
            const activity = liveSessionActivity(session.liveRun);
            if (activity) next.set(session.id, activity);
          }
          cursor = page.nextCursor;
        } while (cursor && !cancelled && !isHidden());
        setRoster((previous) => (sameActivityMap(previous, next) ? previous : next));
      } catch {
        // Do not keep claiming a background run is active after losing its source.
        if (!cancelled && !isHidden() && !refreshAfterFlight)
          setRoster((previous) => (previous.size === 0 ? previous : new Map()));
      } finally {
        refreshing = false;
        if (!cancelled && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void refresh();
          } else {
            timer = setTimeout(() => void refresh(), 5000);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        clearTimeout(timer);
        timer = undefined;
      } else if (refreshing) {
        refreshAfterFlight = true;
      } else {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled]);
  const activeId = active?.id;
  const activeState = active?.activity;
  const previousActivities = useRef<ReadonlyMap<string, SessionActivityState>>(new Map());
  const activities = useMemo(() => {
    const next = new Map(enabled ? roster : []);
    if (enabled && activeId && activeState) next.set(activeId, activeState);
    else if (activeId && activeState !== undefined) next.delete(activeId);
    if (sameActivityMap(previousActivities.current, next)) return previousActivities.current;
    return next;
  }, [enabled, roster, activeId, activeState]);
  useLayoutEffect(() => {
    previousActivities.current = activities;
  }, [activities]);
  return <ActivityContext.Provider value={activities}>{children}</ActivityContext.Provider>;
}

export function SessionActivityIndicator({ sessionId }: { sessionId: string }) {
  const activity = useContext(ActivityContext).get(sessionId);
  if (!activity) return null;
  const Icon = activity === 'running' ? Loader2 : activity === 'waiting' ? CircleHelp : Clock3;
  const label = productStatusPresentation('task', activity).label;
  return (
    <span
      className="sess-list-activity"
      data-state={activity}
      role="img"
      aria-label={label}
      title={label}
    >
      <Icon size={14} className={activity === 'running' ? 'sess-spinner' : undefined} aria-hidden />
    </span>
  );
}
