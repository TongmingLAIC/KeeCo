import { useMemo, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ApiError } from '@keeco/shared/api';
import type { SessionExtensionOwner } from '@keeco/shared/pluginUI/sessionExtensions';
import type { SessionPanelBinding } from '@keeco/shared/pluginUI/sessionPanels';
import type { SessionTargetAnnotationMark } from '@keeco/shared/pluginUI/sessionTarget';
import type { InteractionTab } from './useInteractionTabs';
import { InteractionView } from './InteractionView';
import {
  useInteractionTabs,
  interactionResourceTab,
  isInteractionTool
} from './useInteractionTabs';
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import { useBrowserActivityNavigation } from './useBrowserActivityNavigation';
import { ComputerTabStart } from './ComputerTabStart';
import { BrowserTabStart } from './BrowserTabStart';
import { interactionsApi } from '@keeco/shared/api/interactions';

type Tab = { key: string; kind: string; title: string };
function isResourceTab(tab: Tab | undefined): tab is InteractionTab {
  return tab?.kind === 'interaction-resource';
}
export function useResourceWorkspace<Target, Closed extends { tab: Tab }>({
  tabs,
  sessionId,
  remoteSession,
  connection,
  mobile,
  workspaceScope,
  toolActivity,
  setDocumentOpenError
}: {
  tabs: {
    tabs: readonly Tab[];
    active: string | null;
    isCurrent: () => boolean;
    open: (tab: InteractionTab, options?: { replaceTab: Target }) => void;
    attach: (
      tab: InteractionTab,
      presentation: 'foreground' | 'background',
      replacesKey?: string
    ) => void;
    captureTarget: (key: string) => Target;
    isTargetCurrent: (target: Target) => boolean;
    updateLocation: (key: string, url: string) => void;
    rename: (key: string, title: string) => void;
    restoreClosed: (entry: Closed, replacement?: InteractionTab) => void;
  };
  sessionId?: string;
  remoteSession: boolean;
  connection: string;
  mobile: boolean;
  workspaceScope: string;
  toolActivity: SessionExtensionOwner['toolActivity'];
  setDocumentOpenError: (error: string) => void;
}) {
  const { user } = useAuth();
  const location = useLocation();
  const interactionResourcesAvailable =
    !remoteSession && !!user && !user.unavailableFeatures?.includes('interactionResources');
  const browserActivity = toolActivity?.(isInteractionTool);
  const restoredInteractionTab = tabs.tabs.some((tab) => tab.kind === 'interaction-resource');
  useInteractionTabs({
    sessionId: sessionId ?? undefined,
    enabled:
      interactionResourcesAvailable &&
      connection !== 'revoked' &&
      !!(browserActivity || restoredInteractionTab),
    activityKey: browserActivity,
    isCurrent: tabs.isCurrent,
    showBrowser: !mobile,
    attach: tabs.attach
  });
  const latestTabs = useRef(tabs);
  latestTabs.current = tabs;
  // Draft tabs move with the accepted conversation. Bind them to its real host ID.
  const boundInteractions = useMemo(() => new Set<string>(), [workspaceScope]);
  const [bindingError, setBindingError] = useState('');
  useBrowserActivityNavigation({
    sessionId,
    enabled: interactionResourcesAvailable && (!sessionId || connection === 'live'),
    search: location.search,
    visit: location.key,
    open: tabs.open,
    onError: setBindingError
  });
  useEffect(() => {
    setBindingError('');
    if (!interactionResourcesAvailable || !sessionId || remoteSession || connection !== 'live')
      return;
    let active = true;
    for (const tab of tabs.tabs) {
      if (!isResourceTab(tab) || boundInteractions.has(tab.resourceId)) continue;
      const id = tab.resourceId;
      void interactionsApi.associateSession(id, sessionId).then(
        () => {
          boundInteractions.add(id);
        },
        (error) => {
          if (active)
            setBindingError(
              error instanceof Error ? error.message : interfaceCopy('会话网页绑定失败')
            );
        }
      );
    }
    return () => {
      active = false;
    };
  }, [
    interactionResourcesAvailable,
    sessionId,
    remoteSession,
    connection,
    boundInteractions,
    tabs.tabs
  ]);
  const openStatusBrowserResource =
    interactionResourcesAvailable && sessionId && !remoteSession && connection === 'live'
      ? async (resourceId: string) => {
          const { resources } = await interactionsApi.listResources('browser', sessionId);
          const resource = resources.find((row) => row.resourceId === resourceId);
          if (!tabs.isCurrent() || !resource)
            throw Error(interfaceCopy('本次运行的网页已不可用。'));
          tabs.open(interactionResourceTab(resource));
        }
      : undefined;

  return {
    available: interactionResourcesAvailable,
    error: bindingError,
    openResource: openStatusBrowserResource,
    restore(entry: Closed) {
      const tab = entry.tab;
      if (!isResourceTab(tab) || tab.resourceKind !== 'browser' || !tab.url) return;
      const url = tab.url;
      return (async () => {
        const resource = await interactionsApi.launch({
          kind: 'browser',
          url,
          ...(sessionId ? { sessionId } : {})
        });
        notifyBrowserPagesChanged();
        if (!tabs.isCurrent()) {
          await interactionsApi.stop(resource.resourceId, 'browser-restore-cancelled');
          return;
        }
        tabs.restoreClosed(
          entry,
          interactionResourceTab({ ...resource, url: resource.url ?? url })
        );
      })();
    },
    async canClose(closing?: Tab) {
      if (isResourceTab(closing) && (closing.resourceKind === 'browser' || closing.desktop)) {
        try {
          const result = await interactionsApi.stop(
            closing.resourceId,
            closing.desktop ? 'desktop-tab-closed' : 'browser-tab-closed'
          );
          if (!result.stopConfirmed)
            throw new Error(
              interfaceCopy(
                closing.desktop ? '桌面断开尚未确认，请重试。' : '浏览器关闭尚未确认，请重试。'
              )
            );
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) {
            setDocumentOpenError(
              error instanceof Error
                ? error.message
                : interfaceCopy(closing.desktop ? '桌面断开尚未确认，请重试。' : '浏览器关闭失败')
            );
            return false;
          }
        }
      }

      return true;
    },
    renderTab(
      tab: Tab,
      handback: SessionPanelBinding['handback'],
      addPendingAnnotation: (mark: SessionTargetAnnotationMark) => void
    ) {
      if (isResourceTab(tab))
        return (
          <InteractionView
            resourceId={tab.resourceId}
            locatePage={
              new URLSearchParams(location.search).get('browserResource') === tab.resourceId
                ? {
                    id: new URLSearchParams(location.search).get('browserPage') ?? '',
                    key: location.key
                  }
                : undefined
            }
            layout="workspace"
            active={tabs.active === tab.key}
            resourceKind={tab.resourceKind}
            onTitle={(title) => tabs.rename(tab.key, title)}
            initialAddress={tab.url}
            onWorkflowHandback={handback}
            onLocation={(url) => tabs.updateLocation(tab.key, url)}
            onReopen={
              tab.resourceKind === 'browser'
                ? async (url, restartOnly) => {
                    const replaceTab = tabs.captureTarget(tab.key);
                    if (!tabs.isTargetCurrent(replaceTab)) return;
                    const resource = await interactionsApi.launch({
                      kind: 'browser',
                      url,
                      ...(restartOnly ? { restartOnly } : {}),
                      ...(sessionId ? { sessionId, replacesResourceId: tab.resourceId } : {})
                    });
                    notifyBrowserPagesChanged();
                    if (!tabs.isTargetCurrent(replaceTab)) {
                      if (!tabs.isCurrent()) return;
                      if (
                        latestTabs.current.tabs.some(
                          (item) => isResourceTab(item) && item.resourceId === resource.resourceId
                        )
                      )
                        return;
                      await interactionsApi.stop(
                        resource.resourceId,
                        'browser-tab-closed-during-restore'
                      );
                      return;
                    }
                    tabs.attach(
                      interactionResourceTab({
                        ...resource,
                        url: resource.url ?? url,
                        title: tab.title
                      }),
                      'background',
                      tab.key
                    );
                  }
                : undefined
            }
            onAnnotate={addPendingAnnotation}
          />
        );
      if (tab.kind === 'browser' || tab.kind === 'computer') {
        const replaceTab = tabs.captureTarget(tab.key);
        const onOpen = (resource: Parameters<typeof interactionResourceTab>[0]) => {
          if (!tabs.isTargetCurrent(replaceTab)) return false;
          tabs.open(interactionResourceTab(resource), { replaceTab });
          return true;
        };
        return tab.kind === 'browser' ? (
          <BrowserTabStart onOpen={onOpen} sessionId={sessionId} />
        ) : (
          <ComputerTabStart
            onOpenResource={onOpen}
            sessionId={sessionId}
            local={!remoteSession && hostCapability('localIdentity', user)}
          />
        );
      }
    }
  };
}
