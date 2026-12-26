import type { WorkspaceTool } from '@keeco/shared/pluginUI/workspaceTabs';
import type { WorkspaceFile } from '@keeco/shared/pluginUI/workspace';
import { tabPresentation, workspaceTabProvider, workspaceTools } from './workspaceTabRegistry';
import type { ContributedTab } from '@keeco/shared/pluginUI/sessionWorkspace';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { WorkspaceResourceTab } from './workspaceResourceRegistry';
import {
  browserContainerKey,
  browserNewTabKey,
  containerSubTabs,
  editorContainerKey,
  emptyEditorContainer,
  emptyTerminalContainer,
  normalizeWorkspaceView,
  projectWorkspaceView,
  readWorkspaceLayout,
  terminalContainerKey,
  workspaceSubRoute,
  writeWorkspaceLayout,
  type BrowserSubTab,
  type ClosedEntry,
  type EditorSubTab,
  type TerminalSubTab,
  type WorkspaceContainerKey,
  type WorkspaceContainers,
  type WorkspaceLayout
} from './workspaceTabStorage';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionDocumentFile } from '@keeco/shared/pluginUI/sessionDocuments';
import type { FileEntry } from './FileEntries';
import { fileEntryKey } from '../../shared/pluginUI/fileNavigation';
import type { EditorScopeContinuation } from '@keeco/shared/pluginUI/editorDraftStorage';
import { canCloseWorkspaceTab } from './workspaceTabActions';
export type {
  BrowserContainerLayout,
  BrowserSubTab,
  ClosedEntry,
  EditorContainerLayout,
  EditorSubTab,
  TerminalContainerLayout,
  TerminalSubTab,
  WorkspaceContainers,
  WorkspaceContainerKey,
  WorkspaceLayout,
  WorkspaceLayoutDraft
} from './workspaceTabStorage';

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
/** The panel's resident main surfaces; the collapsed pill shows only these. */
export const mainPanelTabKinds = ['kee', 'materials', 'market', 'settings'] as const;
/** Wider default split for the content-heavy main panel tabs; a dragged ratio still wins. */
const mainPanelDefaultRatio = 0.6;

export type SessionTab =
  | WorkspaceResourceTab
  | ContributedTab
  | { key: string; kind: 'session-agent'; title: string; memberKey: string }
  | { key: string; kind: SessionTool | 'start'; title: string }
  | { key: string; kind: 'document'; title: string; file: SessionDocumentFile }
  | { key: string; kind: 'file'; title: string; entry: FileEntry }
  | { key: string; kind: 'artifact'; title: string; resourceId: string; versionRef: string }
  // Session-window main tabs (retired dock tool panel): one instance each.
  | {
      key: 'market';
      kind: 'market';
      title: string;
      category: string;
      categoryVersion?: number;
      seed?: string;
    }
  | {
      key: 'project-details';
      kind: 'project-details';
      title: string;
      projectId?: string;
      tab?: string;
    }
  | { key: 'materials'; kind: 'materials'; title: string; section?: string }
  // The KeeBot main tab: the retired /kee auxiliary views live here as its sub-tabs.
  | { key: 'kee'; kind: 'kee'; title: string; view?: string }
  // Settings live in the tool panel as one main tab; `address` seeds its
  // embedded router so deep links highlight the requested sub-section.
  | { key: 'settings'; kind: 'settings'; title: string; address?: string }
  // Container placeholders occupy the top-level list; nested tabs live in `containers`.
  | { key: string; kind: 'editor-container'; title: string }
  | { key: string; kind: 'browser-container'; title: string }
  | { key: string; kind: 'terminal-container'; title: string };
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
function closedAttribution(tab: SessionTab): {
  container?: WorkspaceContainerKey;
  panel?: 'terminal';
} {
  const route = workspaceSubRoute(tab);
  if (!route) return {};
  return { container: route.container, ...(route.panel ? { panel: route.panel } : {}) };
}
/** Resolves a key to its nested list; undefined for top-level keys and placeholders. */
function subRouteOfKey(containers: WorkspaceContainers, key: string) {
  const editor = containers.editor;
  if (editor) {
    if (editor.subTabs.some((tab) => tab.key === key)) return { container: 'editor' as const };
    if (editor.terminalPanel.subTabs.some((tab) => tab.key === key))
      return { container: 'editor' as const, panel: 'terminal' as const };
  }
  if (containers.browser?.subTabs.some((tab) => tab.key === key))
    return { container: 'browser' as const };
  if (containers.terminal?.subTabs.some((tab) => tab.key === key))
    return { container: 'terminal' as const };
  return undefined;
}

/**
 * The KeeBot main tab is resident to the KeeBot home session window: a stored
 * kee descriptor restored into another session's strip is residue, so the
 * restore drops it together with the selection and closed records that point
 * at it.
 */
function dropKeeTab(layout: WorkspaceLayout): WorkspaceLayout {
  const storedKee = layout.tabs.some((tab) => tab.kind === 'kee');
  const closedKee = layout.closed?.some((entry) => entry.tab.kind === 'kee');
  if (!storedKee && !closedKee) return layout;
  const tabs = layout.tabs.filter((tab) => tab.kind !== 'kee');
  return {
    ...layout,
    tabs,
    active: layout.active === 'kee' ? (tabs[0]?.key ?? null) : layout.active,
    ...(layout.lastActive === 'kee' ? { lastActive: undefined } : {}),
    ...(layout.closed ? { closed: layout.closed.filter((entry) => entry.tab.kind !== 'kee') } : {})
  };
}

/** Keys identify local UI tabs only. All resource identities come from the server. */
export function useWorkspaceTabs(
  scope: string,
  persist = false,
  continuation?: EditorScopeContinuation,
  restoreActive = true,
  keeTabEnabled = true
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
    const stored = layout && (keeTabEnabled ? layout : dropKeeTab(layout));
    return {
      scope,
      scopeToken,
      tabs: [] as SessionTab[],
      active: null as string | null,
      lastActive: undefined as string | undefined,
      full: false,
      ratio: undefined as number | undefined,
      dismissed: [] as string[],
      ...stored,
      containers: (layout?.containers ?? {}) as WorkspaceContainers,
      instances: Object.fromEntries(
        [...(layout?.tabs ?? []), ...containerSubTabs(layout?.containers)].map((tab) => [
          tab.key,
          {}
        ])
      ),
      // Session visits retain their resources without expanding the right pane.
      // First-message admission continues an already visible workspace.
      ...(!restoreActive && continuation?.to !== scope
        ? { active: null, full: false, lastActive: stored?.active ?? stored?.lastActive }
        : {}),
      restored: Boolean(layout),
      closed: (stored?.closed ?? []) as ClosedEntry[],
      adopted: continuation ? [continuation.key] : ([] as string[])
    };
  }, [scope, scopeToken, persist, continuation?.key, restoreActive, keeTabEnabled]);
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
        dismissed: state.dismissed,
        containers: state.containers,
        closed: state.closed
      });
  }, [persist, scope, state]);
  // Async opens/close guards belong to the mounted visit, including when returning
  // to the same session. A completed operation from an earlier visit is obsolete.
  // Operations run against the flat projected view and are routed back into the
  // nested containers afterwards, so pre-PR2 callers keep their v1 semantics.
  const update = useCallback(
    (updater: (previous: typeof state) => typeof state) =>
      setState((previous) => {
        if (previous.scopeToken !== scopeToken) return previous;
        const view = projectWorkspaceView(
          previous.tabs,
          previous.active,
          previous.lastActive,
          previous.containers
        );
        const base = {
          ...previous,
          tabs: view.tabs,
          active: view.active,
          lastActive: view.lastActive
        };
        const draft = updater(base);
        if (draft === base) return previous;
        const next = normalizeWorkspaceView(
          draft.tabs,
          draft.active,
          draft.lastActive,
          draft.containers
        );
        // Browser and terminal containers have no explicitly-kept empty surface:
        // they exist only while they carry sub tabs, so an emptied one drains here
        // instead of lingering as an invisible zombie that the next attach would
        // resurrect as a surprise tab. The files container is the kept exception:
        // it survives emptied (normalizeWorkspaceView) until the user closes its
        // main tab through clearContainer.
        for (const kind of ['browser', 'terminal'] as const) {
          if (next.containers[kind] && !next.containers[kind]!.subTabs.length)
            delete next.containers[kind];
        }
        return {
          ...draft,
          tabs: next.tabs,
          active: next.active,
          lastActive: next.lastActive,
          containers: next.containers,
          instances: Object.fromEntries(
            [...next.tabs, ...containerSubTabs(next.containers)].map((tab) => [
              tab.key,
              previous.instances[tab.key] ?? {}
            ])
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
        // The start guide is a consumed launcher: its replacement appends at the
        // strip's right end instead of inheriting the guide's slot, which other
        // tabs may precede.
        const appendAtEnd = position < 0 || (replaced?.kind === 'start' && existingPosition < 0);
        const insertAt = appendAtEnd
          ? tabs.length
          : base.tabs.slice(0, position).filter((item) => !remove(item)).length;
        tabs.splice(insertAt, 0, selected);
        // Opening a file tab reveals the docked file tree once: the tree is the
        // file's own context. Only this open event re-expands, so a manual
        // collapse afterwards stays respected.
        const editor = base.containers.editor;
        const revealTree = selected.kind === 'project-file' && editor?.tree.collapsed === true;
        return {
          ...base,
          tabs,
          closed: base.closed.filter((item) => !matches(item.tab)),
          dismissed: base.dismissed.filter((key) => key !== selected.key),
          active: selected.key,
          lastActive: selected.key,
          full: full ?? base.full,
          containers:
            revealTree && editor
              ? {
                  ...base.containers,
                  editor: { ...editor, tree: { ...editor.tree, collapsed: false } }
                }
              : base.containers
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
  const openTool = useCallback(
    (kind: SessionTool, options?: WorkspaceTabOpenOptions) => {
      // The browser container owns a single shared launch page; reopening
      // focuses it instead of stacking blank browsers (its extra windows come
      // from openBrowserTab, which uses unique keys inside the container).
      if (kind === 'browser') {
        open({ key: browserNewTabKey, kind, title: sessionToolNames[kind] }, options);
        return;
      }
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
  /** New browser window; an existing blank launch page is focused instead of stacked. */
  const openBrowserTab = useCallback(() => {
    update((previous) => {
      const launch = previous.tabs.find((tab) => tab.kind === 'browser');
      if (launch)
        return previous.active === launch.key
          ? previous
          : { ...previous, active: launch.key, lastActive: launch.key };
      let key: string;
      do {
        key = `browser:${++sequence.current}`;
      } while (previous.tabs.some((tab) => tab.key === key));
      return {
        ...previous,
        tabs: [...previous.tabs, { key, kind: 'browser', title: sessionToolNames.browser }],
        active: key,
        lastActive: key
      };
    });
  }, [update]);
  const updateBrowserLocation = useCallback(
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
          title: interfaceCopy('工具')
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
  /** In-place payload patch for a mounted tab (main-tab category and details view). */
  const patchTab = useCallback(
    (key: string, patch: (tab: SessionTab) => SessionTab) =>
      update((previous) => {
        const index = previous.tabs.findIndex((tab) => tab.key === key);
        if (index < 0) return previous;
        const tabs = [...previous.tabs];
        tabs[index] = patch(tabs[index]!);
        return { ...previous, tabs };
      }),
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
  const select = useCallback(
    (key: string) =>
      update((previous) =>
        previous.tabs.some((tab) => tab.key === key) ||
        key === editorContainerKey ||
        key === browserContainerKey ||
        key === terminalContainerKey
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
        // Closing the last visible tab falls back to the kept files main tab:
        // its emptied container survives the close, so the workspace shows the
        // files empty state instead of hiding.
        const active =
          previous.active && closing.has(previous.active)
            ? (next?.key ?? (previous.containers?.editor ? editorContainerKey : null))
            : previous.active;
        const order = previous.tabs.map((item) => item.key);
        const removed = previous.tabs.flatMap((tab, tabIndex) =>
          closing.has(tab.key) && tab.kind !== 'start'
            ? [{ tab, index: tabIndex, order, ...closedAttribution(tab) }]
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
  /**
   * Silent removal: the tab leaves the strip with no closed or dismissed
   * record, so a context retraction (the KeeBot main tab leaving a session
   * that is not its home window) cannot resurrect through restore-closed.
   */
  const forget = useCallback(
    (keys: string[]) =>
      update((previous) => {
        const closing = new Set(keys);
        const index = previous.tabs.findIndex((tab) => tab.key === previous.active);
        const tabs = previous.tabs.filter((tab) => !closing.has(tab.key));
        if (tabs.length === previous.tabs.length) return previous;
        const next =
          previous.tabs.slice(index + 1).find((tab) => !closing.has(tab.key)) ?? tabs.at(-1);
        const active =
          previous.active && closing.has(previous.active)
            ? (next?.key ?? (previous.containers?.editor ? editorContainerKey : null))
            : previous.active;
        return {
          ...previous,
          tabs,
          active,
          lastActive:
            active ??
            (previous.lastActive &&
            !closing.has(previous.lastActive) &&
            tabs.some((tab) => tab.key === previous.lastActive)
              ? previous.lastActive
              : tabs.at(-1)?.key),
          closed: previous.closed.filter((item) => !closing.has(item.tab.key)),
          dismissed: previous.dismissed.filter((key) => !closing.has(key)),
          full: tabs.length ? previous.full : false
        };
      }),
    [update]
  );
  const close = useCallback((key: string) => closeMany([key]), [closeMany]);
  /**
   * Context entry reset: replaces the strip with the given top-level tabs on a
   * fresh layout. The tool panel is scoped to the entered session's project,
   * so entering a session resets the panel to that session type's initial
   * state instead of carrying the previous session's tabs over.
   */
  const reset = useCallback(
    (tabs: SessionTab[] = []) =>
      update(() => ({
        scope,
        scopeToken,
        tabs,
        active: tabs[0]?.key ?? null,
        lastActive: tabs[0]?.key,
        full: false,
        ratio: undefined,
        dismissed: [],
        closed: [],
        restored: false,
        adopted: [],
        instances: {},
        containers: {}
      })),
    [scope, scopeToken, update]
  );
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
    (entry: ClosedEntry, replacement?: SessionTab) => {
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
  // Nested-tab operation family: the write path for PR2 UIs. These route through the
  // same projected update, so they stay consistent with the read-only projection above.
  const openSub = useCallback(
    (tab: SessionTab, options: WorkspaceTabOpenOptions = {}) => {
      if (!workspaceSubRoute(tab)) return;
      open(tab, options);
    },
    [open]
  );
  const attachSub = useCallback(
    (
      tab: EditorSubTab | TerminalSubTab | BrowserSubTab,
      presentation?: 'foreground' | 'background',
      replacesKey?: string
    ) => {
      if (!workspaceSubRoute(tab)) return;
      attach(tab, presentation, replacesKey);
    },
    [attach]
  );
  const closeSub = useCallback((key: string) => close(key), [close]);
  const closeManySub = useCallback((keys: string[]) => closeMany(keys), [closeMany]);
  const selectSub = useCallback((key: string) => select(key), [select]);
  /** Reordering stays inside one container list; cross-container moves are rejected. */
  const reorderSub = useCallback(
    (key: string, target: string, after = false) => {
      const from = subRouteOfKey(liveState.current.containers, key);
      const to = subRouteOfKey(liveState.current.containers, target);
      if (!from || !to || from.container !== to.container || from.panel !== to.panel) return;
      reorder(key, target, after);
    },
    [reorder]
  );
  const restoreClosedSub = useCallback(
    (entry: ClosedEntry, replacement?: SessionTab) => {
      if (!entry.container) return;
      restoreClosed(entry, replacement);
    },
    [restoreClosed]
  );
  const updateSubLocation = useCallback(
    (key: string, url: string) => {
      if (url !== '' && !/^https?:\/\//i.test(url)) return;
      if (subRouteOfKey(liveState.current.containers, key)?.container !== 'browser') return;
      update((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) =>
          tab.key === key && tab.kind === 'interaction-resource' && tab.resourceKind === 'browser'
            ? { ...tab, url }
            : tab
        )
      }));
    },
    [update]
  );
  const ensureContainer = useCallback(
    (kind: WorkspaceContainerKey) =>
      update((previous) =>
        previous.containers[kind]
          ? previous
          : {
              ...previous,
              containers: {
                ...previous.containers,
                ...(kind === 'editor'
                  ? { editor: emptyEditorContainer() }
                  : kind === 'terminal'
                    ? { terminal: emptyTerminalContainer() }
                    : { browser: { subTabs: [], activeSub: null } })
              }
            }
      ),
    [update]
  );
  /** Drops an ensured container so its placeholder leaves the strip with it. */
  const clearContainer = useCallback(
    (kind: WorkspaceContainerKey) =>
      update((previous) => {
        if (!previous.containers[kind]) return previous;
        const containers = { ...previous.containers };
        delete containers[kind];
        return { ...previous, containers };
      }),
    [update]
  );
  /** Post-create landing intent: surface the editor (files) container tab. */
  const openFilesContainer = useCallback(() => {
    ensureContainer('editor');
    update((previous) =>
      previous.tabs.some((tab) => tab.key === editorContainerKey)
        ? { ...previous, active: editorContainerKey }
        : {
            ...previous,
            active: editorContainerKey,
            tabs: [
              ...previous.tabs,
              {
                key: editorContainerKey,
                kind: 'editor-container' as const,
                title: interfaceCopy('编辑器')
              }
            ]
          }
    );
  }, [ensureContainer, update]);
  /** Query for the PR2 confirm dialog: the nested tabs a container close would dismiss. */
  const closeContainer = useCallback(
    (
      key: string
    ): { container: WorkspaceContainerKey; subTabs: SessionTab[]; keys: string[] } | undefined => {
      const containers = liveState.current.containers;
      if (key === 'editor-container') {
        const editor = containers.editor;
        if (!editor) return undefined;
        const subTabs = [...editor.subTabs, ...editor.terminalPanel.subTabs];
        return { container: 'editor', subTabs, keys: subTabs.map((tab) => tab.key) };
      }
      if (key === 'browser-container') {
        const browser = containers.browser;
        if (!browser) return undefined;
        return {
          container: 'browser',
          subTabs: [...browser.subTabs],
          keys: browser.subTabs.map((tab) => tab.key)
        };
      }
      if (key === terminalContainerKey) {
        const terminal = containers.terminal;
        if (!terminal) return undefined;
        return {
          container: 'terminal',
          subTabs: [...terminal.subTabs],
          keys: terminal.subTabs.map((tab) => tab.key)
        };
      }
      return undefined;
    },
    []
  );
  /** Editor dock layout: tree width and collapsed state, persisted with the layout. */
  const setEditorTree = useCallback(
    (patch: { width?: number; collapsed?: boolean }) =>
      update((previous) => {
        const editor = previous.containers.editor;
        if (!editor) return previous;
        return {
          ...previous,
          containers: {
            ...previous.containers,
            editor: {
              ...editor,
              tree: {
                ...editor.tree,
                ...(patch.width !== undefined && Number.isFinite(patch.width) && patch.width > 0
                  ? { width: patch.width }
                  : {}),
                ...(patch.collapsed === undefined ? {} : { collapsed: patch.collapsed })
              }
            }
          }
        };
      }),
    [update]
  );
  /** Terminal panel layout: visibility and height, persisted with the layout. */
  const setTerminalPanel = useCallback(
    (patch: { open?: boolean; height?: number }) =>
      update((previous) => {
        const editor = previous.containers.editor;
        if (!editor) return previous;
        return {
          ...previous,
          containers: {
            ...previous.containers,
            editor: {
              ...editor,
              terminalPanel: {
                ...editor.terminalPanel,
                ...patch,
                ...(patch.height === undefined ||
                (Number.isFinite(patch.height) && patch.height > 0)
                  ? {}
                  : { height: undefined })
              }
            }
          }
        };
      }),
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
  // Compatibility projection: pre-PR2 callers see exactly the flat v1 tab list.
  // Memoized so effect dependencies like [tabs, active] stay referentially stable
  // across renders that do not change the underlying layout state.
  const view = useMemo(
    () =>
      projectWorkspaceView(current.tabs, current.active, current.lastActive, current.containers),
    [current.tabs, current.active, current.lastActive, current.containers]
  );
  const activeTab = view.tabs.find((tab) => tab.key === view.active);
  const defaultRatio =
    activeTab && (mainPanelTabKinds as readonly string[]).includes(activeTab.kind)
      ? mainPanelDefaultRatio
      : undefined;
  return {
    ...current,
    tabs: view.tabs,
    active: view.active,
    lastActive: view.lastActive,
    ratio: current.ratio ?? defaultRatio,
    containers: current.containers,
    isCurrent,
    captureTarget,
    isTargetCurrent,
    open,
    attach,
    pin,
    openTool,
    openBrowserTab,
    replacePluginWithFile,
    relocateTabs,
    updateLocation,
    updateBrowserLocation,
    openSub,
    attachSub,
    closeSub,
    closeManySub,
    selectSub,
    reorderSub,
    restoreClosedSub,
    updateSubLocation,
    ensureContainer,
    openFilesContainer,
    clearContainer,
    closeContainer,
    setEditorTree,
    setTerminalPanel,
    // PR2 nested view: the raw top-level strip with container placeholders and the
    // raw selection; `tabs`/`active` above stay the flat PR1 projection.
    topTabs: current.tabs,
    topActive: current.active,
    resumeKey: view.active ?? view.lastActive ?? view.tabs.at(-1)?.key,
    newTab,
    hide,
    hideIfActive,
    rename,
    patchTab,
    updateFileEntry,
    select,
    close,
    closeMany,
    forget,
    reset,
    reorder,
    lastClosed,
    restoreClosed,
    toggleFull,
    setRatio,
    onKeyDown
  };
}
