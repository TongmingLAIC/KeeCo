import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { composeSessionUI } from '@keeco/shared/pluginUI/session';
import { record } from '@keeco/shared/pluginUI/callValues';
import {
  ContributionContext,
  SessionContributions
} from '@keeco/shared/pluginUI/sessionExtensions';
import type { PluginWorkspaceHost } from '@keeco/shared/pluginUI/workspace';
import type { SessionItemView } from './types';

type Workspace = PluginWorkspaceHost & {
  tabs: readonly { key: string; kind: string; pluginKey?: string; view?: string }[];
  closeMany(keys: string[]): void;
};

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
  const calls = useMemo(() => {
    if (!sessionId || !items || !enabled) return [];
    return Object.values(items).flatMap((item) => {
      if (item.sessionId !== sessionId || item.kind !== 'call') return [];
      const call = record(item.payload);
      const activity = record(call?.activity);
      if (
        !call ||
        typeof call.tool !== 'string' ||
        !['running', 'succeeded', 'completed', 'ok'].includes(String(call.status)) ||
        call.externalActivity ||
        (call.kind && call.kind !== 'tool') ||
        (activity && activity.source !== 'call')
      )
        return [];
      const at = Date.parse(String(call.settledAt ?? call.timelineAt));
      if (
        call.status !== 'running' &&
        !(liveRunId && call.runId === liveRunId) &&
        !(at >= store.openedAt)
      )
        return [];
      const operation =
        typeof activity?.identity === 'string' && activity.identity !== call.tool
          ? activity.identity
          : undefined;
      return [{ tool: call.tool, operation, key: [item.itemId, item.revision] }];
    });
  }, [enabled, sessionId, items, liveRunId, store]);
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
              toolActivity: (matches) => {
                const keys = calls
                  .filter(({ tool, operation }) => matches(tool, operation))
                  .map(({ key }) => key);
                return keys.length ? JSON.stringify(keys) : undefined;
              },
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
    [store, scopeKey, sessionId, active, enabled, calls, pluginTabs]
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
  return { ...ui, surface };
}
