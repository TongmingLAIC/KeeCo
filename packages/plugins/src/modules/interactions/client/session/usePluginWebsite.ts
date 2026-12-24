import { parseBrowserUrl } from '@keeco/shared/browserAddress';
import { useMemo } from 'react';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interactionResourceTab, type InteractionTab } from './useInteractionTabs';
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import type { TabIdentity } from '@keeco/shared/pluginUI/sessionWorkspace';

interface WebsiteTabs<Target> {
  scopeToken: object;
  tabs: readonly TabIdentity[];
  active: string | null;
  isCurrent(): boolean;
  select(key: string): void;
  captureTarget(key: string): Target;
  isTargetCurrent(target: Target): boolean;
  open(tab: InteractionTab, options?: { replaceTab?: Target }): void;
}

/** Open the installation's entry page in the same workspace as its mention. */
export function usePluginWebsite<Target>(tabs: WebsiteTabs<Target>, sessionId?: string) {
  const pending = useMemo(() => new Map<string, Promise<string>>(), [tabs.scopeToken]);
  return (url: string, reveal: boolean) => {
    const origin = new URL(url).origin;
    const opening = pending.get(origin);
    if (opening) return opening;
    const open = async () => {
      const current = () => {
        if (!tabs.isCurrent()) throw new Error(interfaceCopy('会话打开失败，请重试'));
      };
      current();
      const blank = tabs.tabs.find((tab) => tab.key === tabs.active && tab.kind === 'browser');
      const replaceTab = blank && tabs.captureTarget(blank.key);
      // A draft has no server association yet. Only consider its own workspace tabs.
      const matches = (address?: string) => address && parseBrowserUrl(address)?.origin === origin;
      const existing = tabs.tabs
        .filter((tab): tab is InteractionTab => tab.kind === 'interaction-resource')
        .find((tab) => tab.resourceKind === 'browser' && matches(tab.url));
      if (!sessionId && existing?.kind === 'interaction-resource') {
        if (reveal) tabs.select(existing.key);
        return existing.resourceId;
      }
      if (sessionId) {
        const { resources } = await interactionsApi.listResources('browser', sessionId);
        current();
        const live = resources.filter((row) => row.status === 'ready' || row.status === 'active');
        const resource = live.find(
          (row) =>
            matches(row.url) ||
            (!row.url &&
              existing?.kind === 'interaction-resource' &&
              row.resourceId === existing.resourceId)
        );
        if (resource) {
          if (reveal) tabs.open(interactionResourceTab({ ...resource, url: resource.url ?? url }));
          return resource.resourceId;
        }
      }
      const resource = await interactionsApi.launch({
        kind: 'browser',
        url,
        ...(sessionId ? { sessionId } : {})
      });
      notifyBrowserPagesChanged();
      if (!tabs.isCurrent()) {
        await interactionsApi.stop(resource.resourceId, 'plugin-website-session-changed');
        current();
      }
      tabs.open(
        interactionResourceTab({ ...resource, url, title: url }),
        replaceTab && tabs.isTargetCurrent(replaceTab) ? { replaceTab } : {}
      );
      return resource.resourceId;
    };
    const result = open().finally(() => pending.delete(origin));
    pending.set(origin, result);
    return result;
  };
}
