import { useEffect } from 'react';
import { observeProjectFiles } from '@keeco/plugins/projects/client/projectApi';

// One observer per open project; observers remount on every session view switch,
// so the map carries the last confirmed observation across mounts. A remount
// inside the stale window skips its immediate first poll (the versioned readers
// refetch on mount anyway) to avoid a burst of identical requests.
const recentObservations = new Map<string, number>();
const REMOUNT_STALE_MS = 15000;

/** One observer per open project. Hints fan out to the existing version-aware readers. */
export function ProjectFileUpdates({ projectId }: { projectId: string }) {
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activePass: AbortController | undefined;
    let activePassForced = false;
    let refreshAfterFlight = false;
    let forceReconcile = false;
    let revision: string | null | undefined;
    let lastReconciled = Date.now();
    let delay = 2000;
    // Adaptive cadence: unchanged observations back off 2s -> 4s -> 8s -> 15s,
    // a change or a forced pass returns to the fast 2s poll. errorBase keeps the
    // original error doubling separate from the adaptive schedule.
    let unchangedStreak = 0;
    let errorBase = 2000;
    const isHidden = () => document.visibilityState === 'hidden';
    const refresh = () => {
      lastReconciled = Date.now();
      window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: projectId }));
    };
    const check = async () => {
      if (controller.signal.aborted || activePass) return;
      clearTimeout(timer);
      timer = undefined;
      if (isHidden()) return;
      const passController = new AbortController();
      activePass = passController;
      const abortPass = () => passController.abort();
      controller.signal.addEventListener('abort', abortPass, { once: true });
      refreshAfterFlight = false;
      const forcedThisPass = forceReconcile;
      activePassForced = forcedThisPass;
      forceReconcile = false;
      try {
        const observation = await observeProjectFiles(projectId, passController.signal);
        if (passController.signal.aborted || controller.signal.aborted || isHidden()) return;
        const watching = observation.state === 'watching' || observation.state === 'starting';
        const hadBaseline = revision !== undefined;
        const changed = hadBaseline && observation.revision !== revision;
        revision = observation.revision;
        // OS notifications may be coalesced/lost; focus, reconnect and periodic reads recover.
        if (changed || forcedThisPass || Date.now() - lastReconciled >= 30000) refresh();
        recentObservations.set(projectId, Date.now());
        errorBase = watching ? 2000 : 15000;
        unchangedStreak =
          watching && hadBaseline && !changed && !forcedThisPass
            ? Math.min(unchangedStreak + 1, 3)
            : 0;
        delay = watching ? Math.min(15000, 2000 * 2 ** unchangedStreak) : 15000;
      } catch {
        if (passController.signal.aborted) return;
        // No authoritative reply means no change claim. Recover after reconnect or next poll.
        forceReconcile = true;
        delay = Math.min(errorBase * 2, 30000);
        errorBase = delay;
      } finally {
        controller.signal.removeEventListener('abort', abortPass);
        activePass = undefined;
        activePassForced = false;
        if (!controller.signal.aborted && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void check();
          } else {
            timer = setTimeout(() => void check(), delay);
          }
        }
      }
    };
    const resume = () => {
      if (activePassForced) return;
      forceReconcile = true;
      if (activePass) {
        refreshAfterFlight = true;
        return;
      }
      void check();
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        // A pending observation cannot cover the next visibility return.
        activePassForced = false;
        refreshAfterFlight = false;
        activePass?.abort();
        clearTimeout(timer);
        timer = undefined;
      } else {
        resume();
      }
    };
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const lastObservedAt = recentObservations.get(projectId);
    const remaining = REMOUNT_STALE_MS - (Date.now() - (lastObservedAt ?? 0));
    if (remaining > 0) timer = setTimeout(() => void check(), remaining);
    else void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [projectId]);
  return null;
}
