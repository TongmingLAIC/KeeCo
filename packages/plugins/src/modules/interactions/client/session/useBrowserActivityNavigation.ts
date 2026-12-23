import { useEffect, useRef } from 'react';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { InteractionTab } from './useInteractionTabs';
import { interactionResourceTab } from './useInteractionTabs';

export function useBrowserActivityNavigation(input: {
  sessionId?: string;
  enabled: boolean;
  search: string;
  visit: string;
  open(tab: InteractionTab): void;
  onError(message: string): void;
}) {
  const done = useRef('');
  const { sessionId, enabled, search, visit, open, onError } = input;
  useEffect(() => {
    const resourceId = new URLSearchParams(search).get('browserResource');
    if (!enabled || !resourceId || done.current === visit) return;
    const controller = new AbortController();
    void interactionsApi
      .listResources('browser', sessionId, controller.signal)
      .then(({ resources }) => {
        if (controller.signal.aborted) return;
        done.current = visit;
        const resource = resources.find((entry) => entry.resourceId === resourceId);
        if (!resource) {
          onError(interfaceCopy('该后台网页已关闭或无法访问。'));
          return;
        }
        open(interactionResourceTab(resource));
      })
      .catch(() => {
        if (!controller.signal.aborted)
          onError(interfaceCopy('无法定位后台网页，请重新点击来源图标。'));
      });
    return () => controller.abort();
  }, [sessionId, enabled, search, visit, open, onError]);
}
