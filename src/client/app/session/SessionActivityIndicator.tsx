import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { CircleHelp, Clock3, Loader2 } from 'lucide-react';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { listSessions } from './sessionApi';
import { watchMobileSessionChanges } from './mobileSessionChanges';
import type { SessionSummary } from './types';

export type SessionActivityState = 'running' | 'waiting' | 'queued';
export interface ActiveSessionActivity {
  id: string;
  summary?: SessionSummary | undefined;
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
interface SessionActivity {
  projectId: string | null;
  activity: SessionActivityState;
}
const ActivityContext = createContext<ReadonlyMap<string, SessionActivity>>(new Map());
// Undefined permits the initial history preview. Null invalidates it after a failed refresh.
const WaitingContext = createContext<SessionSummary[] | null | undefined>(undefined);

export function useSessionActivities() {
  return useContext(ActivityContext);
}

export function useWaitingSessions() {
  return useContext(WaitingContext);
}
const ProjectActivityContext = createContext<ReadonlyMap<string, SessionActivityState>>(new Map());
const activityPriority: Record<SessionActivityState, number> = {
  queued: 1,
  running: 2,
  waiting: 3
};

export function higherPriorityActivity(
  activity: SessionActivityState,
  current: SessionActivityState | undefined
): SessionActivityState {
  return !current || activityPriority[activity] > activityPriority[current] ? activity : current;
}

function sameActivityMap(
  left: ReadonlyMap<string, SessionActivity>,
  right: ReadonlyMap<string, SessionActivity>
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [id, session] of left) {
    const other = right.get(id);
    if (other?.activity !== session.activity || other.projectId !== session.projectId) return false;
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
  const [roster, setRoster] = useState<ReadonlyMap<string, SessionActivity>>(new Map());
  const [waiting, setWaiting] = useState<SessionSummary[] | null>();
  const hasActiveRun = useEffectEvent(() => Boolean(active?.activity));
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | undefined;
    let refreshAfterFlight = false;
    let idle = true;
    const isHidden = () => document.visibilityState === 'hidden';
    const refresh = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || activeController || isHidden()) return;
      const passController = new AbortController();
      activeController = passController;
      refreshAfterFlight = false;
      try {
        const next = new Map<string, SessionActivity>();
        const pending = new Map<string, SessionSummary>();
        let cursor: string | undefined;
        do {
          if (cancelled || passController.signal.aborted || isHidden()) return;
          const page = await listSessions({
            runningOnly: true,
            limit: 100,
            cursor,
            signal: passController.signal
          });
          if (cancelled || passController.signal.aborted || isHidden() || refreshAfterFlight)
            return;
          for (const session of page.sessions) {
            const activity = liveSessionActivity(session.liveRun);
            if (activity) next.set(session.id, { projectId: session.projectId ?? null, activity });
            if (activity === 'waiting') pending.set(session.id, session);
          }
          cursor = page.nextCursor;
        } while (cursor && !cancelled && !passController.signal.aborted && !isHidden());
        idle = !next.size && !hasActiveRun();
        setRoster((previous) => (sameActivityMap(previous, next) ? previous : next));
        setWaiting((previous) =>
          !pending.size && previous?.length === 0 ? previous : [...pending.values()]
        );
      } catch {
        idle = false;
        // Do not keep claiming a background run is active after losing its source.
        if (!cancelled && !passController.signal.aborted && !isHidden() && !refreshAfterFlight) {
          setRoster((previous) => (previous.size === 0 ? previous : new Map()));
          setWaiting(null);
        }
      } finally {
        if (activeController === passController) activeController = undefined;
        if (!cancelled && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void refresh();
          } else {
            timer = setTimeout(() => void refresh(), stopHints && idle ? 60_000 : 5000);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        clearTimeout(timer);
        timer = undefined;
        activeController?.abort();
      } else if (activeController) {
        refreshAfterFlight = true;
      } else {
        void refresh();
      }
    };
    const stopHints = watchMobileSessionChanges(
      onVisibilityChange,
      5000,
      () => idle || !!activeController
    );
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
    return () => {
      cancelled = true;
      stopHints?.();
      clearTimeout(timer);
      activeController?.abort();
      activeController = undefined;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled]);
  const activeId = active?.id;
  const activeState = active?.activity;
  const activeProjectId = active?.projectId;
  // A completed confirmation must not reappear between leaving a conversation and the next poll.
  useEffect(() => {
    if (!activeId || activeState === undefined || activeState === 'waiting') return;
    setWaiting((current) =>
      current?.some((row) => row.id === activeId)
        ? current.filter((row) => row.id !== activeId)
        : current
    );
    setRoster((current) => {
      if (current.get(activeId)?.activity !== 'waiting') return current;
      const next = new Map(current);
      next.delete(activeId);
      return next;
    });
  }, [activeId, activeState, roster]);
  const previousActivities = useRef<ReadonlyMap<string, SessionActivity>>(new Map());
  const activities = useMemo(() => {
    const next = new Map(enabled ? roster : []);
    if (enabled && activeId && activeState) {
      const projectId =
        activeProjectId === undefined ? (next.get(activeId)?.projectId ?? null) : activeProjectId;
      next.set(activeId, { projectId, activity: activeState });
    } else if (activeId && activeState !== undefined) next.delete(activeId);
    if (sameActivityMap(previousActivities.current, next)) return previousActivities.current;
    return next;
  }, [enabled, roster, activeId, activeState, activeProjectId]);
  useLayoutEffect(() => {
    previousActivities.current = activities;
  }, [activities]);
  const projects = useMemo(() => {
    const next = new Map<string, SessionActivityState>();
    for (const { projectId, activity } of activities.values()) {
      if (projectId) next.set(projectId, higherPriorityActivity(activity, next.get(projectId)));
    }
    return next;
  }, [activities]);
  return (
    <ActivityContext.Provider value={activities}>
      <WaitingContext.Provider value={enabled ? waiting : undefined}>
        <ProjectActivityContext.Provider value={projects}>
          {children}
        </ProjectActivityContext.Provider>
      </WaitingContext.Provider>
    </ActivityContext.Provider>
  );
}

export function useProjectActivity(projectIds: readonly string[]) {
  const projects = useContext(ProjectActivityContext);
  let activity: SessionActivityState | undefined;
  for (const projectId of projectIds) {
    const candidate = projects.get(projectId);
    if (candidate) activity = higherPriorityActivity(candidate, activity);
  }
  return activity;
}

export function SessionActivityIndicator({ sessionId }: { sessionId: string }) {
  const activity = useContext(ActivityContext).get(sessionId)?.activity;
  return activity ? <ActivityIndicator activity={activity} /> : null;
}

export function ActivityIndicator({
  activity,
  id
}: {
  activity: SessionActivityState;
  id?: string;
}) {
  const Icon = activity === 'running' ? Loader2 : activity === 'waiting' ? CircleHelp : Clock3;
  const label = productStatusPresentation('task', activity).label;
  return (
    <span
      id={id}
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
