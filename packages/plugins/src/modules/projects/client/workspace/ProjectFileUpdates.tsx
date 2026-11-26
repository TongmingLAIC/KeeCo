import { useEffect } from 'react';
import { observeProjectFiles } from '@keeco/plugins/projects/client/projectApi';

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
        delay = observation.state === 'watching' || observation.state === 'starting' ? 2000 : 15000;
        const changed = revision !== undefined && observation.revision !== revision;
        revision = observation.revision;
        // OS notifications may be coalesced/lost; focus, reconnect and periodic reads recover.
        if (changed || forcedThisPass || Date.now() - lastReconciled >= 30000) refresh();
      } catch {
        if (passController.signal.aborted) return;
        // No authoritative reply means no change claim. Recover after reconnect or next poll.
        forceReconcile = true;
        delay = Math.min(delay * 2, 30000);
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
    void check();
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
