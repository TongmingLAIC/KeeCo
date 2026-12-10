import { useEffect } from 'react';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';
import type { SessionTab } from '../workspace/useWorkspaceTabs';

export function interactionResourceTab(resource: InteractionResourceSummary): SessionTab {
  return {
    key: `interaction:${resource.resourceId}`,
    kind: 'interaction-resource',
    resourceId: resource.resourceId,
    resourceKind: resource.kind,
    ...(resource.kind === 'browser' && resource.url ? { url: resource.url } : {}),
    title: resource.title || (resource.kind === 'browser' ? '浏览器' : '电脑操作')
  };
}

// Discovery remounts on every session view switch, so the map carries the last
// confirmed discovery across mounts. A remount inside the stale window defers
// its first pass (persisted tabs already restore from workspace storage) to
// avoid a burst of identical listResources requests.
const recentDiscoveries = new Map<string, number>();
const REMOUNT_STALE_MS = 15000;

/** Discovery never grants access; mounting a tab renegotiates its owner-bound view. */
export function useInteractionTabs(input: {
  sessionId?: string;
  enabled: boolean;
  isCurrent: () => boolean;
  showBrowser: boolean;
  attach: (
    tab: SessionTab,
    presentation: 'foreground' | 'background',
    replacesKey?: string
  ) => void;
}) {
  const { sessionId, enabled, isCurrent, showBrowser, attach } = input;
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let cancelled = false;
    let seen: Set<string> | undefined;
    let lastResourceIds: Set<string> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | undefined;
    let refreshAfterFlight = false;
    // Adaptive cadence: a pass over an unchanged resource set backs off
    // 3s -> 6s -> 12s -> 15s; any change returns to the fast 3s poll.
    let delay = 3000;
    const isHidden = () => document.visibilityState === 'hidden';
    const discover = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || activeController || isHidden()) return;
      const passController = new AbortController();
      activeController = passController;
      refreshAfterFlight = false;
      try {
        const page = await interactionsApi.listResources(
          undefined,
          sessionId,
          passController.signal
        );
        if (
          cancelled ||
          passController.signal.aborted ||
          isHidden() ||
          refreshAfterFlight ||
          !isCurrent()
        )
          return;
        const fresh = page.resources.filter((row) => !seen?.has(row.resourceId));
        seen = new Set([...(seen ?? []), ...page.resources.map((row) => row.resourceId)]);
        const resourceIds = new Set(page.resources.map((row) => row.resourceId));
        const previousIds = lastResourceIds;
        const unchanged =
          previousIds !== undefined &&
          previousIds.size === resourceIds.size &&
          [...resourceIds].every((id) => previousIds.has(id));
        lastResourceIds = resourceIds;
        delay = unchanged ? Math.min(15000, delay * 2) : 3000;
        recentDiscoveries.set(sessionId, Date.now());
        for (const resource of fresh.reverse())
          attach(
            interactionResourceTab(resource),
            showBrowser && resource.kind === 'browser' ? 'foreground' : 'background',
            resource.replacesResourceId ? `interaction:${resource.replacesResourceId}` : undefined
          );
      } catch {
        /* The resource chooser exposes retry and errors; background discovery stays quiet. */
      } finally {
        if (activeController === passController) activeController = undefined;
        if (!cancelled && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void discover();
          } else {
            timer = setTimeout(() => void discover(), delay);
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
        void discover();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const lastDiscoveredAt = recentDiscoveries.get(sessionId);
    const remaining = REMOUNT_STALE_MS - (Date.now() - (lastDiscoveredAt ?? 0));
    if (remaining > 0) timer = setTimeout(() => void discover(), remaining);
    else void discover();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      activeController?.abort();
      activeController = undefined;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, sessionId, isCurrent, showBrowser, attach]);
}
