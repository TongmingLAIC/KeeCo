import { useEffect, useMemo } from 'react';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';
export interface InteractionTab {
  kind: 'interaction-resource';
  key: string;
  title: string;
  resourceId: string;
  resourceKind: 'browser' | 'computer';
  desktop?: true;
  url?: string;
}
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import { createInteractionPoll } from './interactionPolling';

export function isInteractionTool(tool: string, operation?: string) {
  return [tool, operation].some(
    (name) => name?.startsWith('browser.') || name?.startsWith('computer.')
  );
}

export function interactionResourceTab(resource: InteractionResourceSummary): InteractionTab {
  return {
    key: `interaction:${resource.resourceId}`,
    kind: 'interaction-resource',
    resourceId: resource.resourceId,
    resourceKind: resource.kind,
    ...(resource.desktop ? { desktop: true as const } : {}),
    ...(resource.kind === 'browser' && resource.url ? { url: resource.url } : {}),
    title:
      resource.title ||
      (resource.desktop ? '当前桌面' : resource.kind === 'browser' ? '浏览器' : '电脑操作')
  };
}

/** Discovery never grants access; mounting a tab renegotiates its owner-bound view. */
export function useInteractionTabs(input: {
  sessionId?: string;
  enabled: boolean;
  activityKey?: string | undefined;
  isCurrent: () => boolean;
  showBrowser: boolean;
  attach: (
    tab: InteractionTab,
    presentation: 'foreground' | 'background',
    replacesKey?: string
  ) => void;
}) {
  const { sessionId, enabled, activityKey, isCurrent, showBrowser, attach } = input;
  const seen = useMemo(() => new Set<string>(), [sessionId, isCurrent]);
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let newActivity = Boolean(activityKey);
    const poll = createInteractionPoll([3_000, 3_000, 3_000, 9_000], async (signal) => {
      if (!isCurrent()) return false;
      const { resources } = await interactionsApi.listResources(undefined, sessionId, signal);
      if (signal.aborted || !isCurrent()) return false;
      const fresh = resources.filter((row) => !seen.has(row.resourceId));
      // A new call may operate a different page inside an already attached browser.
      if ((newActivity ? resources : fresh).some((row) => row.kind === 'browser'))
        notifyBrowserPagesChanged();
      newActivity = false;
      for (const resource of fresh.reverse()) {
        seen.add(resource.resourceId);
        attach(
          interactionResourceTab(resource),
          showBrowser && resource.kind === 'browser' ? 'foreground' : 'background',
          resource.replacesResourceId ? `interaction:${resource.replacesResourceId}` : undefined
        );
      }
      return fresh.length > 0;
    });
    poll.wake();
    return poll.dispose;
  }, [enabled, sessionId, activityKey, isCurrent, showBrowser, attach, seen]);
}
