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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let refreshAfterFlight = false;
    const isHidden = () => document.visibilityState === 'hidden';
    const discover = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || inFlight || isHidden()) return;
      inFlight = true;
      refreshAfterFlight = false;
      try {
        const page = await interactionsApi.listResources(undefined, sessionId);
        if (cancelled || !isCurrent()) return;
        const fresh = page.resources.filter((row) => !seen?.has(row.resourceId));
        seen = new Set([...(seen ?? []), ...page.resources.map((row) => row.resourceId)]);
        for (const resource of fresh.reverse())
          attach(
            interactionResourceTab(resource),
            showBrowser && resource.kind === 'browser' ? 'foreground' : 'background',
            resource.replacesResourceId ? `interaction:${resource.replacesResourceId}` : undefined
          );
      } catch {
        /* The resource chooser exposes retry and errors; background discovery stays quiet. */
      } finally {
        inFlight = false;
        if (!cancelled && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void discover();
          } else {
            timer = setTimeout(() => void discover(), 3000);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        clearTimeout(timer);
        timer = undefined;
      } else if (inFlight) {
        refreshAfterFlight = true;
      } else {
        void discover();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void discover();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, sessionId, isCurrent, showBrowser, attach]);
}
