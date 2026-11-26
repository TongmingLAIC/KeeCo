import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { composeSessionUI } from '@keeco/shared/pluginUI/session';
import {
  ContributionContext,
  SessionContributions
} from '@keeco/shared/pluginUI/sessionExtensions';
import type { PluginWorkspaceHost } from '@keeco/shared/pluginUI/workspace';

type Workspace = PluginWorkspaceHost & {
  tabs: readonly { key: string; kind: string; pluginKey?: string; view?: string }[];
  closeMany(keys: string[]): void;
};

/** Host supplies only scope and workspace operations. Plugins own state and UI. */
export function useSessionExtensions({
  scopeKey,
  sessionId,
  workspace,
  enabled = true
}: {
  scopeKey: string;
  sessionId?: string;
  workspace?: Workspace;
  enabled?: boolean;
}) {
  const store = useMemo(() => new SessionContributions(), [scopeKey]);
  const entries = useSyncExternalStore(store.subscribe, store.snapshot);
  const ui = useMemo(() => composeSessionUI(enabled ? entries : []), [enabled, entries]);
  const latest = useRef({ scopeKey, workspace });
  latest.current = { scopeKey, workspace };
  const active = workspace?.active;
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
              workspace:
                active === undefined
                  ? undefined
                  : {
                      active,
                      open: (tab) => {
                        if (latest.current.scopeKey === scopeKey)
                          latest.current.workspace?.open(tab);
                      },
                      hideIfActive: (key) => {
                        if (latest.current.scopeKey === scopeKey)
                          latest.current.workspace?.hideIfActive(key);
                      }
                    }
            }}
          />
        </ContributionContext.Provider>
      ) : null,
    [store, scopeKey, sessionId, active, enabled]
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
