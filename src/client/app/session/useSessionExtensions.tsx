import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { composeSessionUI } from '@keeco/shared/pluginUI/session';
import { decodeCallValue, record } from '@keeco/shared/pluginUI/callValues';
import { usePluginClients } from '../plugins/clientActivation';
import {
  ContributionContext,
  SessionContributions,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import type { PluginWorkspaceHost } from '@keeco/shared/pluginUI/workspace';
import type { SessionItemView } from './types';

type Workspace = PluginWorkspaceHost & {
  tabs: readonly { key: string; kind: string; pluginKey?: string; view?: string }[];
  closeMany(keys: string[]): void;
};

export function useSessionToolActivity(
  sessionId: string | undefined,
  items: Record<string, SessionItemView> | undefined,
  liveRunId: string | undefined,
  openedAt = Infinity
) {
  const { toolActivity, installations, receipts } = useMemo<{
    toolActivity?: SessionExtensionOwner['toolActivity'];
    installations: string[];
    receipts: string[];
  }>(() => {
    const installations: string[] = [];
    const receipts: string[] = [];
    if (!sessionId || !items) return { installations, receipts };
    const calls = Object.values(items).flatMap((item) => {
      if (item.sessionId !== sessionId || item.kind !== 'call') return [];
      const call = record(item.payload);
      const activity = record(call?.activity);
      const lifecycle = record(call?.pluginLifecycle);
      if (
        liveRunId &&
        call?.runId === liveRunId &&
        lifecycle?.state === 'mounted' &&
        typeof lifecycle.installationId === 'string'
      ) {
        installations.push(lifecycle.installationId);
      }
      if (
        !call ||
        typeof call.tool !== 'string' ||
        call.externalActivity ||
        (call.kind && call.kind !== 'tool') ||
        (activity && activity.source !== 'call')
      )
        return [];
      const receipt = record(decodeCallValue(call.receipt ?? call.detail));
      const installation = record(receipt?.plugin)?.installationId;
      if (!['running', 'succeeded', 'completed', 'ok'].includes(String(call.status))) {
        if (
          typeof installation === 'string' &&
          ['failed', 'cancelled'].includes(String(call.status))
        )
          receipts.push(installation);
        return [];
      }
      const at = Date.parse(String(call.settledAt ?? call.timelineAt));
      const running = call.status === 'running';
      const current = running || (liveRunId && call.runId === liveRunId) || at >= openedAt;
      if (typeof installation === 'string') installations.push(installation);
      else if (call.tool.startsWith('plugin.native-'))
        installations.push(call.tool.slice('plugin.native-'.length));
      const operation =
        typeof activity?.identity === 'string' && activity.identity !== call.tool
          ? activity.identity
          : undefined;
      return [{ tool: call.tool, operation, running, current, key: [item.itemId, item.revision] }];
    });
    if (!calls.length) return { installations, receipts };
    const toolActivity: SessionExtensionOwner['toolActivity'] = (matches, scope = 'current') => {
      const keys = calls
        .filter(
          (call) => (scope === 'history' || call[scope]) && matches(call.tool, call.operation)
        )
        .map(({ key }) => key);
      return keys.length ? JSON.stringify(keys) : undefined;
    };
    return { toolActivity, installations, receipts };
  }, [sessionId, items, liveRunId, openedAt]);
  usePluginClients([...installations, ...receipts]);
  return { toolActivity, installations };
}

export function useSessionExtensions({
  scopeKey,
  sessionId,
  items,
  liveRunId,
  workspace,
  enabled = true
}: {
  scopeKey: string;
  sessionId?: string;
  items?: Record<string, SessionItemView>;
  liveRunId?: string;
  workspace?: Workspace;
  enabled?: boolean;
}) {
  const store = useMemo(
    () => new SessionContributions({ scopeKey, sessionId }),
    [scopeKey, sessionId]
  );
  const entries = useSyncExternalStore(store.subscribe, store.snapshot);
  const ui = useMemo(() => composeSessionUI(enabled ? entries : []), [enabled, entries]);
  const latest = useRef({ scopeKey, sessionId, workspace, enabled });
  latest.current = { scopeKey, sessionId, workspace, enabled };
  const active = workspace?.active;
  const pluginTabs = workspace?.tabs.some((tab) => tab.kind === 'plugin')
    ? workspace.tabs
    : undefined;
  const { toolActivity, installations } = useSessionToolActivity(
    sessionId,
    enabled ? items : undefined,
    liveRunId,
    store.openedAt
  );
  // Stable host operations prevent contribution publication from remounting plugins.
  const surface = useMemo(
    () =>
      enabled ? (
        <ContributionContext.Provider value={store}>
          <SlotOutlet
            name="session.extensions"
            owner={{
              scopeKey,
              sessionId,
              openedAt: store.openedAt,
              installationIds: installations,
              toolActivity,
              hasWorkspaceView: (pluginKey, prefix) =>
                Boolean(
                  pluginTabs?.some(
                    (tab) =>
                      tab.kind === 'plugin' &&
                      tab.pluginKey === pluginKey &&
                      tab.view?.startsWith(prefix)
                  )
                ),
              workspace:
                active === undefined
                  ? undefined
                  : {
                      active,
                      open: (tab) => {
                        if (
                          latest.current.enabled &&
                          latest.current.scopeKey === scopeKey &&
                          latest.current.sessionId === sessionId
                        )
                          latest.current.workspace?.open(tab);
                      },
                      attach: (tab, presentation) => {
                        if (
                          latest.current.enabled &&
                          latest.current.scopeKey === scopeKey &&
                          latest.current.sessionId === sessionId
                        )
                          latest.current.workspace?.attach?.(tab, presentation);
                      },
                      hideIfActive: (key) => {
                        if (
                          latest.current.enabled &&
                          latest.current.scopeKey === scopeKey &&
                          latest.current.sessionId === sessionId
                        )
                          latest.current.workspace?.hideIfActive(key);
                      }
                    }
            }}
          />
        </ContributionContext.Provider>
      ) : null,
    [store, scopeKey, sessionId, active, enabled, toolActivity, pluginTabs, installations]
  );
  const previous = useRef({ store, views: ui.workspace });
  useEffect(() => {
    const removed =
      previous.current.store === store
        ? previous.current.views.filter(
            (old) =>
              !ui.workspace.some(
                (entry) => entry.pluginKey === old.pluginKey && entry.view === old.view
              )
          )
        : [];
    previous.current = { store, views: ui.workspace };
    const keys = workspace?.tabs
      .filter(
        (tab) =>
          tab.kind === 'plugin' &&
          removed.some((entry) => entry.pluginKey === tab.pluginKey && entry.view === tab.view)
      )
      .map((tab) => tab.key);
    if (keys?.length) workspace?.closeMany(keys);
  }, [store, ui.workspace, workspace]);
  return { ...ui, surface, toolActivity, installations };
}
