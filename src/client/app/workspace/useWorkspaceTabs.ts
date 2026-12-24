import type { WorkspaceTool } from '@keeco/shared/pluginUI/workspaceTabs';
import { tabPresentation, workspaceTabProvider, workspaceTools } from './workspaceTabRegistry';
import type { ContributedTab } from '@keeco/shared/pluginUI/sessionWorkspace';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { WorkspaceResourceTab } from './workspaceResourceRegistry';
import type { WorkspaceFile } from '@keeco/shared/pluginUI/workspace';
import { readWorkspaceLayout, writeWorkspaceLayout } from './workspaceTabStorage';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionDocumentFile } from '@keeco/shared/pluginUI/sessionDocuments';
import type { FileEntry } from './FileEntries';
import { fileEntryKey } from '../../shared/pluginUI/fileNavigation';
import type { EditorScopeContinuation } from '@keeco/shared/pluginUI/editorDraftStorage';
import { canCloseWorkspaceTab } from './workspaceTabActions';

/** A mounted tab occurrence, not just a reusable resource key. */
export interface WorkspaceTabTarget {
  key: string;
  instance: object;
  scopeToken: object;
}
export interface WorkspaceTabOpenOptions {
  full?: boolean;
  replacePreviewKey?: string;
  /** Only an explicit navigation from a chooser may consume that chooser. */
  replaceTab?: WorkspaceTabTarget;
}

export type SessionTool =
  'changes' | 'goals' | 'participants' | 'collaboration' | 'fork' | WorkspaceTool;
export interface PersonalFilesView {
  folderId: string;
  layout: 'grid' | 'list';
}
export type SessionTab =
  | WorkspaceResourceTab
  | ContributedTab
  | { key: string; kind: 'session-agent'; title: string; memberKey: string }
  | { key: string; kind: SessionTool | 'start'; title: string }
  | { key: string; kind: 'document'; title: string; file: SessionDocumentFile }
  | { key: string; kind: 'file'; title: string; entry: FileEntry }
  | { key: string; kind: 'artifact'; title: string; resourceId: string; versionRef: string };
export const sessionToolNames = {
  get changes() {
    return interfaceCopy('产物与变更');
  },
  get goals() {
    return interfaceCopy('目标与续行');
  },
  get participants() {
    return interfaceCopy('参与与权限');
  },
  get collaboration() {
    return interfaceCopy('协作任务');
  },
  get fork() {
    return interfaceCopy('会话分支');
  }
} as Record<SessionTool, string>;
for (const tool of workspaceTools.values())
  Object.defineProperty(sessionToolNames, tool.kind, { enumerable: true, get: () => tool.title });
function pinTab(tab: SessionTab): SessionTab {
  return 'preview' in tab ? { ...tab, preview: false } : tab;
}
export function documentTabKey(file: SessionDocumentFile) {
  return fileEntryKey({
    kind: file.documentId ? 'document' : 'attachment',
    id: file.documentId || file.attachmentId || ''
  });
}

/** Authority IDs win. An unresolved import alias may join its resolved document. */
function sameDocumentTab(left: SessionTab, right: SessionTab): boolean {
  if (left.kind !== 'document' || right.kind !== 'document') return false;
  if (left.file.documentId && right.file.documentId)
    return left.file.documentId === right.file.documentId;
  return Boolean(left.file.attachmentId && left.file.attachmentId === right.file.attachmentId);
}

/** Keys identify local UI tabs only. All resource identities come from the server. */
export function useWorkspaceTabs(
  scope: string,
  persist = false,
  continuation?: EditorScopeContinuation,
  restoreActive = true
) {
  useInterfaceLanguage();
  const scopeToken = useMemo(() => ({}), [scope]);
  const liveScopeToken = useRef<object | null>(scopeToken);
  liveScopeToken.current = scopeToken;
  useLayoutEffect(() => {
    liveScopeToken.current = scopeToken;
    return () => {
      liveScopeToken.current = null;
    };
  }, [scopeToken]);
  const isCurrent = useCallback(() => liveScopeToken.current === scopeToken, [scopeToken]);
  const initial = useMemo(() => {
    const layout = persist ? readWorkspaceLayout(scope) : undefined;
    return {
      scope,
      scopeToken,
      tabs: [] as SessionTab[],
      active: null as string | null,
      lastActive: undefined as string | undefined,
      full: false,
      ratio: undefined as number | undefined,
      dismissed: [] as string[],
      ...layout,
      instances: Object.fromEntries((layout?.tabs ?? []).map((tab) => [tab.key, {}])),
      // Session visits retain their resources without expanding the right pane.
      // First-message admission continues an already visible workspace.
      ...(!restoreActive && continuation?.to !== scope
        ? { active: null, full: false, lastActive: layout?.active ?? layout?.lastActive }
        : {}),
      restored: Boolean(layout),
      closed: [] as { tab: SessionTab; index: number; order: string[] }[],
      adopted: continuation ? [continuation.key] : ([] as string[])
    };
  }, [scope, scopeToken, persist, continuation?.key, restoreActive]);
  const [state, setState] = useState(initial);
  const newContinuation =
    continuation !== undefined &&
    continuation.to === scope &&
    !state.adopted.includes(continuation.key);
  if (state.scope !== scope || state.scopeToken !== scopeToken || newContinuation) {
    const carry = newContinuation && continuation.from === state.scope;
    const adopted = newContinuation ? [...state.adopted, continuation.key] : state.adopted;
    setState(
      state.scope === scope
        ? // Fast Refresh can invalidate the visit memo while retaining state. Rebind
          // the existing layout so new actions work and old async actions stay obsolete.
          { ...state, scopeToken, adopted }
        : carry
          ? { ...state, scope, scopeToken, restored: true, adopted }
          : { ...initial, adopted }
    );
  }
  const current = state.scope === scope ? state : initial;
  const liveState = useRef(current);
  liveState.current = current;
  const captureTarget = useCallback(
    (key: string): WorkspaceTabTarget => ({
      key,
      instance: liveState.current.instances[key],
      scopeToken
    }),
    [scopeToken]
  );
  const isTargetCurrent = useCallback(
    (target: WorkspaceTabTarget) =>
      isCurrent() &&
      target.scopeToken === scopeToken &&
      Boolean(target.instance) &&
      liveState.current.instances[target.key] === target.instance,
    [isCurrent, scopeToken]
  );
  useEffect(() => {
    if (persist && state.scope === scope)
      writeWorkspaceLayout(scope, {
        tabs: state.tabs,
        active: state.active,
        lastActive: state.lastActive,
        full: state.full,
        ratio: state.ratio,
        dismissed: state.dismissed
      });
  }, [persist, scope, state]);
  // Async opens/close guards belong to the mounted visit, including when returning
  // to the same session. A completed operation from an earlier visit is obsolete.
  const update = useCallback(
    (updater: (previous: typeof state) => typeof state) =>
      setState((previous) => {
        if (previous.scopeToken !== scopeToken) return previous;
        const next = updater(previous);
        if (next.tabs === previous.tabs) return next;
        return {
          ...next,
          instances: Object.fromEntries(
            next.tabs.map((tab) => [tab.key, previous.instances[tab.key] ?? {}])
          )
        };
      }),
    [scopeToken]
  );
  const sequence = useRef(0);
  const open = useCallback(
    (tab: SessionTab, options: WorkspaceTabOpenOptions = {}) => {
      update((previous) => {
        const base = previous;
        const { full, replacePreviewKey, replaceTab } = options;
        if (
          replaceTab &&
          (replaceTab.scopeToken !== base.scopeToken ||
            !replaceTab.instance ||
            base.instances[replaceTab.key] !== replaceTab.instance)
        )
          return previous;
        const matches = (item: SessionTab) => item.key === tab.key || sameDocumentTab(item, tab);
        const existing = base.tabs.filter(matches);
        const resolved = existing.find((item) => item.kind === 'document' && item.file.documentId);
        let selected = tab.kind === 'document' && !tab.file.documentId && resolved ? resolved : tab;
        const preview = tabPresentation(tab).preview;
        if (
          preview &&
          existing.some((item) => item.kind === tab.kind && !tabPresentation(item).preview)
        )
          selected = pinTab(selected);
        const replaced = base.tabs.find((item) => item.key === replaceTab?.key);
        const replacementKey =
          replaced && (replaced.kind === 'start' || tabPresentation(replaced).replaceable)
            ? replaced.key
            : undefined;
        const remove = (item: SessionTab) =>
          matches(item) ||
          item.key === replacementKey ||
          (item.key === replacePreviewKey && tabPresentation(item).preview && !existing.length);
        const tabs = base.tabs
          .filter((item) => !remove(item))
          .map((item) =>
            preview && item.kind === tab.kind && tabPresentation(item).preview ? pinTab(item) : item
          );
        const existingPosition = base.tabs.findIndex(matches);
        const position = existingPosition >= 0 ? existingPosition : base.tabs.findIndex(remove);
        const insertAt =
          position >= 0
            ? base.tabs.slice(0, position).filter((item) => !remove(item)).length
            : tabs.length;
        tabs.splice(insertAt, 0, selected);
        return {
          ...base,
          tabs,
          closed: base.closed.filter((item) => !matches(item.tab)),
          dismissed: base.dismissed.filter((key) => key !== selected.key),
          active: selected.key,
          lastActive: selected.key,
          full: full ?? base.full
        };
      });
    },
    [update]
  );
  const attach = useCallback(
    (tab: SessionTab, presentation?: 'foreground' | 'background', replacesKey?: string) => {
      update((previous) => {
        if (
          previous.closed.some((item) => item.tab.key === tab.key) ||
          previous.dismissed.includes(tab.key)
        )
          return previous;
        if (replacesKey) {
          if (
            previous.dismissed.includes(replacesKey) ||
            previous.closed.some((item) => item.tab.key === replacesKey)
          )
            return previous;
          const idx = previous.tabs.findIndex((item) => item.key === replacesKey);
          if (idx >= 0 && replacesKey !== tab.key)
            return {
              ...previous,
              tabs: previous.tabs
                .filter((item) => item.key !== tab.key)
                .map((item) => (item.key === replacesKey ? { ...tab, title: item.title } : item)),
              active: previous.active === replacesKey ? tab.key : previous.active,
              lastActive: previous.lastActive === replacesKey ? tab.key : previous.lastActive
            };
        }
        if (previous.tabs.some((item) => item.key === tab.key)) return previous;
        let active = previous.active;
        if (presentation === 'foreground' || (!presentation && !active)) active = tab.key;
        return {
          ...previous,
          tabs: [...previous.tabs, tab],
          active,
          lastActive: active ?? previous.lastActive ?? tab.key
        };
      });
    },
    [update]
  );
  const replacePluginWithFile = useCallback(
    (target: WorkspaceTabTarget, file: WorkspaceFile) => {
      update((previous) => {
        if (
          target.scopeToken !== previous.scopeToken ||
          !target.instance ||
          previous.instances[target.key] !== target.instance ||
          !previous.tabs.some((tab) => tab.key === target.key && tab.kind === 'plugin')
        )
          return previous;
        const tab: SessionTab =
          'documentId' in file
            ? { key: documentTabKey(file), kind: 'document', title: file.name, file }
            : {
                key: documentTabKey(file),
                kind: 'file',
                title: file.name,
                entry: {
                  kind: 'attachment',
                  id: file.attachmentId,
                  name: file.name,
                  mediaType: file.mediaType,
                  version: null
                }
              };
        const matches = (item: SessionTab) => item.key === tab.key || sameDocumentTab(item, tab);
        const existing = previous.tabs.find(matches);
        const key = existing?.key ?? tab.key;
        return {
          ...previous,
          tabs: existing
            ? previous.tabs.filter((item) => item.key !== target.key)
            : previous.tabs.map((item) => (item.key === target.key ? tab : item)),
          active: previous.active === target.key ? key : previous.active,
          lastActive: previous.lastActive === target.key ? key : previous.lastActive,
          closed: previous.closed.filter((item) => !matches(item.tab)),
          dismissed: previous.dismissed.filter((item) => item !== key)
        };
      });
    },
    [update]
  );
  const pin = useCallback(
    (key: string) =>
      update((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) =>
          tab.key === key && tabPresentation(tab).preview ? pinTab(tab) : tab
        )
      })),
    [update]
  );
  const openTool = useCallback(
    (kind: SessionTool, options?: WorkspaceTabOpenOptions) => {
      let key: string = kind;
      if (workspaceTools.get(kind)?.multiple) {
        do {
          key = `${kind}:${++sequence.current}`;
        } while (liveState.current.tabs.some((tab) => tab.key === key));
      }
      open({ key, kind, title: sessionToolNames[kind] }, options);
    },
    [open]
  );
  const updateLocation = useCallback(
    (key: string, url: string) => {
      update((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) =>
          tab.key === key
            ? (workspaceTabProvider(tab.kind)?.updateLocation?.(tab, url) ?? tab)
            : tab
        )
      }));
    },
    [update]
  );
  const newTab = useCallback(
    (full?: boolean) => {
      update((previous) => {
        const base = previous;
        const existing = base.tabs.find((tab) => tab.kind === 'start');
        let key = existing?.key;
        if (!key) {
          do {
            key = `start:${++sequence.current}`;
          } while (base.tabs.some((tab) => tab.key === key));
        }
        const tab: SessionTab = existing ?? {
          key,
          kind: 'start',
          title: interfaceCopy('新标签页')
        };
        return {
          ...base,
          tabs: existing ? base.tabs : [...base.tabs, tab],
          active: key,
          lastActive: key,
          full: full ?? base.full
        };
      });
    },
    [update]
  );
  const hide = useCallback(
    () =>
      update((previous) => ({
        ...previous,
        lastActive: previous.active ?? previous.lastActive,
        active: null
      })),
    [update]
  );
  const hideIfActive = useCallback(
    (key: string) =>
      update((previous) =>
        previous.active === key ? { ...previous, lastActive: key, active: null } : previous
      ),
    [update]
  );
  const rename = useCallback(
    (key: string, title: string) =>
      update((previous) =>
        previous.tabs.some((tab) => tab.key === key && tab.title !== title)
          ? {
              ...previous,
              tabs: previous.tabs.map((tab) => (tab.key === key ? { ...tab, title } : tab))
            }
          : previous
      ),
    [update]
  );
  const updateFileEntry = useCallback(
    (entry: FileEntry) =>
      update((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) =>
          tab.kind === 'file' && tab.key === fileEntryKey(entry)
            ? { ...tab, title: entry.name, entry }
            : tab
        )
      })),
    [update]
  );
  const relocateTabs = useCallback(
    (kind: ContributedTab['kind'], resourceScope: string, source: string, destination: string) =>
      update((previous) => {
        const handler = workspaceTabProvider(kind)?.relocate;
        if (!handler) return previous;
        const mapping = new Map<string, string>();
        const relocate = (tab: SessionTab): SessionTab => {
          if (tab.kind !== kind) return tab;
          const moved = handler(tab, resourceScope, source, destination);
          if (moved?.kind !== kind) return tab;
          mapping.set(tab.key, moved.key);
          return moved;
        };
        const tabs = previous.tabs.map(relocate);
        return {
          ...previous,
          tabs,
          active: previous.active ? (mapping.get(previous.active) ?? previous.active) : null,
          lastActive: previous.lastActive
            ? (mapping.get(previous.lastActive) ?? previous.lastActive)
            : undefined,
          closed: previous.closed.map((entry) => ({ ...entry, tab: relocate(entry.tab) }))
        };
      }),
    [update]
  );
  const select = useCallback(
    (key: string) =>
      update((previous) =>
        previous.tabs.some((tab) => tab.key === key)
          ? { ...previous, active: key, lastActive: key }
          : previous
      ),
    [update]
  );
  const closeMany = useCallback(
    (keys: string[]) =>
      update((previous) => {
        const closing = new Set(keys.filter((key) => canCloseWorkspaceTab(previous.tabs, key)));
        const index = previous.tabs.findIndex((tab) => tab.key === previous.active);
        const tabs = previous.tabs.filter((tab) => !closing.has(tab.key));
        const next =
          previous.tabs.slice(index + 1).find((tab) => !closing.has(tab.key)) ?? tabs.at(-1);
        const active =
          previous.active && closing.has(previous.active) ? (next?.key ?? null) : previous.active;
        const removed = previous.tabs.flatMap((tab, index) =>
          closing.has(tab.key) && tab.kind !== 'start'
            ? [{ tab, index, order: previous.tabs.map((item) => item.key) }]
            : []
        );
        if (tabs.length === previous.tabs.length) return previous;
        const closed = [
          ...previous.closed.filter((item) => !closing.has(item.tab.key)),
          ...removed.filter(({ tab }) => tab.kind !== 'resource')
        ].slice(-30);
        return {
          ...previous,
          tabs,
          active,
          closed,
          dismissed: [
            ...new Set([...previous.dismissed, ...removed.map(({ tab }) => tab.key)])
          ].slice(-200),
          lastActive:
            active ??
            (tabs.some((tab) => tab.key === previous.lastActive)
              ? previous.lastActive
              : tabs.at(-1)?.key),
          full: tabs.length ? previous.full : false
        };
      }),
    [update]
  );
  const close = useCallback((key: string) => closeMany([key]), [closeMany]);
  const reorder = useCallback(
    (key: string, target: string, after = false) => {
      update((previous) => {
        const tab = previous.tabs.find((item) => item.key === key);
        if (!tab || key === target || !previous.tabs.some((item) => item.key === target))
          return previous;
        const tabs = previous.tabs.filter((item) => item.key !== key);
        tabs.splice(tabs.findIndex((item) => item.key === target) + Number(after), 0, tab);
        return { ...previous, tabs };
      });
    },
    [update]
  );
  const lastClosed = current.closed.at(-1);
  const restoreClosed = useCallback(
    (entry: { tab: SessionTab; index: number; order: string[] }, replacement?: SessionTab) => {
      update((previous) => {
        if (previous.scope !== scope) return previous;
        const nextTab = replacement ?? entry.tab;
        const existing = previous.tabs.find((tab) => sameDocumentTab(tab, nextTab));
        const restoredTab = existing ?? nextTab;
        const tabs = previous.tabs.filter(
          (tab) => tab.key !== entry.tab.key && tab.key !== existing?.key
        );
        {
          const right = entry.order
            .slice(entry.index + 1)
            .find((key) => tabs.some((tab) => tab.key === key));
          const left = entry.order
            .slice(0, entry.index)
            .reverse()
            .find((key) => tabs.some((tab) => tab.key === key));
          const index = right
            ? tabs.findIndex((tab) => tab.key === right)
            : left
              ? tabs.findIndex((tab) => tab.key === left) + 1
              : Math.min(entry.index, tabs.length);
          tabs.splice(index, 0, restoredTab);
        }
        return {
          ...previous,
          tabs,
          active: restoredTab.key,
          lastActive: restoredTab.key,
          closed: previous.closed.filter((item) => item.tab.key !== entry.tab.key),
          dismissed: previous.dismissed.filter((key) => key !== restoredTab.key)
        };
      });
    },
    [scope, update]
  );
  const setRatio = useCallback(
    (ratio?: number) => update((previous) => ({ ...previous, ratio })),
    [update]
  );
  const toggleFull = useCallback(
    () => update((previous) => ({ ...previous, full: !previous.full })),
    [update]
  );
  const onKeyDown = useCallback(
    (event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'preventDefault'>) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        ['b', 'f'].includes(event.key.toLowerCase())
      ) {
        event.preventDefault();
        newTab(event.key.toLowerCase() === 'f');
      }
    },
    [newTab]
  );
  return {
    ...current,
    isCurrent,
    captureTarget,
    isTargetCurrent,
    open,
    attach,
    replacePluginWithFile,
    pin,
    openTool,
    updateLocation,
    resumeKey: current.active ?? current.lastActive ?? current.tabs.at(-1)?.key,
    newTab,
    hide,
    hideIfActive,
    rename,
    updateFileEntry,
    relocateTabs,
    select,
    close,
    closeMany,
    reorder,
    lastClosed,
    restoreClosed,
    toggleFull,
    setRatio,
    onKeyDown
  };
}
