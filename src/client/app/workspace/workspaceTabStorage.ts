import { repositoryComparisonReferenceSchema } from '@keeco/contracts';
import { repositoryComparisonTab } from './repositoryComparisonTab';
import type { SessionTab } from './useWorkspaceTabs';
import { readResourceTab, type WorkspaceResourceTab } from './workspaceResourceRegistry';
import { repositoryReviewReferenceSchema } from '@keeco/contracts';
import { repositoryReviewTab } from './repositoryReviewTab';
import { readPluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';
import { projectFileTabKey, type ProjectFileRevision } from '@keeco/shared/pluginUI/fileNavigation';
import { keeViews } from '@keeco/plugins/kee/client/workspace';

/** Container placeholders sit in the top-level tab list; their content lives in containers. */
export const editorContainerKey = 'editor-container';
export const browserContainerKey = 'browser-container';
export const terminalContainerKey = 'terminal-container';
/** The browser container keeps one reusable launch page instead of stacked blank browsers. */
export const browserNewTabKey = 'browser';
export type WorkspaceContainerKey = 'editor' | 'browser' | 'terminal';
/**
 * Where a nested tab belongs. `panel` stays for legacy layouts that docked terminals in
 * the editor; new terminal resources route to the terminal container.
 */
export type SubRoute = { container: WorkspaceContainerKey; panel?: 'terminal' };
export type EditorSubTab = Extract<SessionTab, { kind: 'project-file' | 'project-reference' }>;
export type TerminalSubTab = WorkspaceResourceTab;
export type BrowserSubTab =
  | { key: string; kind: 'browser'; title: string }
  | {
      key: string;
      kind: 'interaction-resource';
      title: string;
      resourceId: string;
      resourceKind: 'browser';
      url?: string;
    };
export type EditorContainerLayout = {
  subTabs: EditorSubTab[];
  activeSub: string | null;
  tree: { width?: number; collapsed?: boolean };
  terminalPanel: {
    open: boolean;
    height?: number;
    subTabs: TerminalSubTab[];
    activeSub: string | null;
  };
};
export type BrowserContainerLayout = { subTabs: BrowserSubTab[]; activeSub: string | null };
export type TerminalContainerLayout = {
  subTabs: TerminalSubTab[];
  activeSub: string | null;
};
export type WorkspaceContainers = {
  editor?: EditorContainerLayout;
  browser?: BrowserContainerLayout;
  terminal?: TerminalContainerLayout;
};
export type ClosedEntry = {
  tab: SessionTab;
  index: number;
  order: string[];
  /** Container attribution recorded for closed nested tabs; absent for top-level tabs. */
  container?: WorkspaceContainerKey;
  panel?: 'terminal';
};
export type WorkspaceLayout = {
  version: 2;
  tabs: SessionTab[];
  active: string | null;
  containers?: WorkspaceContainers;
  full: boolean;
  lastActive?: string;
  ratio?: number;
  /** Explicitly closed resource views must not return through background discovery. */
  dismissed?: string[];
  closed?: ClosedEntry[];
};
export type WorkspaceLayoutDraft = Omit<WorkspaceLayout, 'version'>;
export const workspaceLayoutKey = (scope: string) => `keeco:workspace-layout:v1:${scope}`;
const CONTAINER_SUB_CAP = 100;
const EDITOR_PLACEHOLDER: SessionTab = {
  key: editorContainerKey,
  kind: 'editor-container',
  title: '编辑器'
};
const BROWSER_PLACEHOLDER: SessionTab = {
  key: browserContainerKey,
  kind: 'browser-container',
  title: '浏览器'
};
const TERMINAL_PLACEHOLDER: SessionTab = {
  key: terminalContainerKey,
  kind: 'terminal-container',
  title: '终端'
};
const text = (value: unknown, max = 2048): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Which container owns a tab kind; undefined for tabs that stay top-level. */
export function workspaceSubRoute(
  tab: Pick<SessionTab, 'kind'> & { provider?: string; resourceKind?: string }
): SubRoute | undefined {
  if (tab.kind === 'project-file' || tab.kind === 'project-reference') return { container: 'editor' };
  if (tab.kind === 'resource' && tab.provider === 'terminal') return { container: 'terminal' };
  if (tab.kind === 'interaction-resource' && tab.resourceKind === 'browser')
    return { container: 'browser' };
  if (tab.kind === 'browser') return { container: 'browser' };
  return undefined;
}
export function workspaceContainerPlaceholder(container: WorkspaceContainerKey): SessionTab {
  if (container === 'editor') return EDITOR_PLACEHOLDER;
  return container === 'terminal' ? TERMINAL_PLACEHOLDER : BROWSER_PLACEHOLDER;
}
export function emptyEditorContainer(): EditorContainerLayout {
  return {
    subTabs: [],
    activeSub: null,
    tree: {},
    terminalPanel: { open: false, subTabs: [], activeSub: null }
  };
}
export function emptyBrowserContainer(): BrowserContainerLayout {
  return { subTabs: [], activeSub: null };
}
export function emptyTerminalContainer(): TerminalContainerLayout {
  return { subTabs: [], activeSub: null };
}
/** Every nested tab descriptor of the given containers, editor files and panel first. */
export function containerSubTabs(containers: WorkspaceContainers | undefined): SessionTab[] {
  const editor = containers?.editor;
  const browser = containers?.browser;
  const terminal = containers?.terminal;
  return [
    ...(editor ? [...editor.subTabs, ...editor.terminalPanel.subTabs] : []),
    ...(browser ? [...browser.subTabs] : []),
    ...(terminal ? [...terminal.subTabs] : [])
  ];
}

/**
 * Read-only upgrade view: container content appears inline exactly like the flat v1 list,
 * so UIs that have not adopted the nested layout keep rendering unchanged.
 */
export function projectWorkspaceView(
  tabs: SessionTab[],
  active: string | null,
  lastActive: string | undefined,
  containers: WorkspaceContainers | undefined
): { tabs: SessionTab[]; active: string | null; lastActive: string | undefined } {
  const view: SessionTab[] = [];
  for (const tab of tabs) {
    if (tab.kind === editorContainerKey) {
      const editor = containers?.editor;
      // A populated container flattens to its content; an emptied one keeps its
      // placeholder so the strip position survives the flat round-trip.
      if (editor && (editor.subTabs.length || editor.terminalPanel.subTabs.length))
        view.push(...editor.subTabs, ...editor.terminalPanel.subTabs);
      else if (editor) view.push(tab);
    } else if (tab.kind === browserContainerKey) {
      const browser = containers?.browser;
      if (browser) view.push(...browser.subTabs);
    } else if (tab.kind === terminalContainerKey) {
      const terminal = containers?.terminal;
      if (terminal) view.push(...terminal.subTabs);
    } else view.push(tab);
  }
  const map = (key: string | null): string | null =>
    key === editorContainerKey
      ? // An explicitly opened files container stays selected even while empty;
        // flat callers only need a truthy selection, never the nested detail.
        containers?.editor
        ? (containers.editor.activeSub ?? editorContainerKey)
        : null
      : key === browserContainerKey
        ? (containers?.browser?.activeSub ?? null)
        : key === terminalContainerKey
          ? (containers?.terminal?.activeSub ?? null)
          : key;
  return {
    tabs: view,
    active: map(active),
    lastActive: lastActive === undefined ? undefined : (map(lastActive) ?? undefined)
  };
}

/**
 * Inverse of the projection: routes each view tab into its container by kind, rebuilds
 * container placeholders at the first owned tab and maps the selection onto the containers.
 */
export function normalizeWorkspaceView(
  tabs: SessionTab[],
  active: string | null,
  lastActive: string | undefined,
  containers: WorkspaceContainers | undefined
): {
  tabs: SessionTab[];
  containers: WorkspaceContainers;
  active: string | null;
  lastActive: string | undefined;
} {
  const files: EditorSubTab[] = [];
  const terminals: TerminalSubTab[] = [];
  const browserSubs: BrowserSubTab[] = [];
  const topTabs: SessionTab[] = [];
  const seenFiles = new Set<string>();
  const seenTerminals = new Set<string>();
  const seenBrowser = new Set<string>();
  const seenTop = new Set<string>();
  let editorPlaced = false;
  let editorSlotAt = -1;
  let editorFirstContentAt = -1;
  let browserPlaced = false;
  let terminalPlaced = false;
  for (const tab of tabs) {
    const route = workspaceSubRoute(tab);
    if (!route) {
      // Placeholders are rebuilt from the routed content below, never copied over.
      if (
        tab.kind === editorContainerKey ||
        tab.kind === browserContainerKey ||
        tab.kind === terminalContainerKey
      ) {
        // The files placeholder keeps its strip position even while its container
        // carries no content (empty containers project flat as placeholders).
        if (tab.kind === editorContainerKey && editorSlotAt < 0) editorSlotAt = topTabs.length;
        continue;
      }
      if (!seenTop.has(tab.key)) {
        seenTop.add(tab.key);
        topTabs.push(tab);
      }
      continue;
    }
    if (route.container === 'editor') {
      if (!editorPlaced) {
        editorPlaced = true;
        editorFirstContentAt = topTabs.length;
      }
      if (route.panel === 'terminal') {
        if (!seenTerminals.has(tab.key)) {
          seenTerminals.add(tab.key);
          terminals.push(tab as TerminalSubTab);
        }
      } else if (!seenFiles.has(tab.key)) {
        seenFiles.add(tab.key);
        files.push(tab as EditorSubTab);
      }
      continue;
    }
    if (route.container === 'terminal') {
      if (!terminalPlaced) {
        terminalPlaced = true;
        topTabs.push(workspaceContainerPlaceholder('terminal'));
      }
      if (!seenTerminals.has(tab.key)) {
        seenTerminals.add(tab.key);
        terminals.push(tab as TerminalSubTab);
      }
      continue;
    }
    if (!browserPlaced) {
      browserPlaced = true;
      topTabs.push(workspaceContainerPlaceholder('browser'));
    }
    if (!seenBrowser.has(tab.key)) {
      seenBrowser.add(tab.key);
      browserSubs.push(tab as BrowserSubTab);
    }
  }
  const editorKeys = new Set<string>(files.map((tab) => tab.key));
  const browserKeys = new Set(browserSubs.map((tab) => tab.key));
  const terminalKeys = new Set(terminals.map((tab) => tab.key));
  const nextContainers: WorkspaceContainers = {};
  if (files.length || containers?.editor) {
    const previous = containers?.editor;
    nextContainers.editor = {
      subTabs: files.slice(0, CONTAINER_SUB_CAP),
      activeSub:
        previous?.activeSub && editorKeys.has(previous.activeSub) ? previous.activeSub : null,
      tree: previous?.tree ?? {},
      // The docked terminal panel is legacy-only; terminals now live in their own container.
      terminalPanel: {
        open: previous?.terminalPanel.open ?? false,
        ...(previous?.terminalPanel.height !== undefined
          ? { height: previous.terminalPanel.height }
          : {}),
        subTabs: [],
        activeSub: null
      }
    };
  }
  if (browserSubs.length || containers?.browser) {
    const previous = containers?.browser;
    nextContainers.browser = {
      subTabs: browserSubs.slice(0, CONTAINER_SUB_CAP),
      activeSub:
        previous?.activeSub && browserKeys.has(previous.activeSub) ? previous.activeSub : null
    };
  }
  if (terminals.length || containers?.terminal) {
    const previous = containers?.terminal;
    nextContainers.terminal = {
      subTabs: terminals.slice(0, CONTAINER_SUB_CAP),
      activeSub:
        previous?.activeSub && terminalKeys.has(previous.activeSub) ? previous.activeSub : null
    };
  }
  // The files container is a first-class surface: once it exists (routed files
  // or an explicitly kept empty container) it survives with its placeholder, so
  // closing the last file leaves the main tab in place for the tree dock and the
  // open guide. Only the explicit container close (clearContainer) removes it —
  // it drops the container from the input, so nothing rebuilds it here. Browser
  // and terminal containers instead drain once emptied (useWorkspaceTabs update).
  // Strip position is preserved across round-trips.
  if (nextContainers.editor) {
    if (!topTabs.some((tab) => tab.kind === editorContainerKey)) {
      const placeholder = workspaceContainerPlaceholder('editor');
      const at = editorSlotAt >= 0 ? editorSlotAt : editorFirstContentAt;
      if (at >= 0) topTabs.splice(Math.min(at, topTabs.length), 0, placeholder);
      else topTabs.push(placeholder);
    }
  }
  const resolveInputKey = (key: string | null): string | null => {
    if (key === null) return null;
    if (key === editorContainerKey)
      return containers?.editor?.activeSub && editorKeys.has(containers.editor.activeSub)
        ? containers.editor.activeSub
        : editorContainerKey;
    if (key === browserContainerKey)
      return containers?.browser?.activeSub && browserKeys.has(containers.browser.activeSub)
        ? containers.browser.activeSub
        : null;
    if (key === terminalContainerKey)
      return containers?.terminal?.activeSub && terminalKeys.has(containers.terminal.activeSub)
        ? containers.terminal.activeSub
        : null;
    return key;
  };
  const projectedActive = resolveInputKey(active);
  const projectedLastActive =
    lastActive === undefined ? undefined : (resolveInputKey(lastActive) ?? undefined);
  let topActive = projectedActive;
  if (projectedActive) {
    const editor = nextContainers.editor;
    const inEditor =
      editor !== undefined &&
      (editor.subTabs.some((tab) => tab.key === projectedActive) ||
        editor.terminalPanel.subTabs.some((tab) => tab.key === projectedActive));
    const inBrowser = nextContainers.browser?.subTabs.some(
      (tab) => tab.key === projectedActive
    );
    const inTerminal = nextContainers.terminal?.subTabs.some(
      (tab) => tab.key === projectedActive
    );
    if (inEditor && editor) {
      topActive = editorContainerKey;
      editor.activeSub = projectedActive;
      if (editor.terminalPanel.subTabs.some((tab) => tab.key === projectedActive))
        editor.terminalPanel.activeSub = projectedActive;
    } else if (inBrowser && nextContainers.browser) {
      topActive = browserContainerKey;
      nextContainers.browser.activeSub = projectedActive;
    } else if (inTerminal && nextContainers.terminal) {
      topActive = terminalContainerKey;
      nextContainers.terminal.activeSub = projectedActive;
    } else if (!topTabs.some((tab) => tab.key === projectedActive)) {
      // The selected tab no longer exists (dropped duplicate or retired kind).
      topActive = topTabs[0]?.key ?? null;
    }
  }
  return {
    tabs: topTabs,
    containers: nextContainers,
    active: topActive,
    lastActive: projectedLastActive
  };
}

/** Persist resource descriptors only. Never serialize draft text, HTML or signed download URLs. */
function descriptor(value: unknown): SessionTab | undefined {
  if (!object(value) || !text(value.key) || !text(value.title, 1024)) return;
  const { key, title, kind } = value;
  if (
    (kind === 'editor-container' ||
      kind === 'browser-container' ||
      kind === 'terminal-container') &&
    key === kind
  )
    return { key, title, kind } as SessionTab;
  if (
    kind === 'session-agent' &&
    value.memberKey !== 'coordinator' &&
    text(value.memberKey, 512) &&
    key === 'session-agent:' + value.memberKey
  )
    return { kind, key, memberKey: value.memberKey, title };
  if (kind === 'plugin') return readPluginWorkspaceTab(value);
  if (kind === 'resource') return readResourceTab(value);
  if (kind === 'repository-comparison') {
    const reference = repositoryComparisonReferenceSchema.safeParse(value.reference);
    return reference.success ? repositoryComparisonTab(reference.data) : undefined;
  }
  if (kind === 'repository-review') {
    const reference = repositoryReviewReferenceSchema.safeParse(value.reference);
    return reference.success ? repositoryReviewTab(reference.data) : undefined;
  }
  if (kind === 'whiteboard' && (value.boardId === undefined || text(value.boardId, 100)))
    return {
      key,
      title,
      kind,
      ...(typeof value.boardId === 'string' ? { boardId: value.boardId } : {})
    };
  if (
    [
      'changes',
      'goals',
      'participants',
      'collaboration',
      'fork',
      'start',
      'browser',
      'computer'
    ].includes(String(kind))
  )
    return { key, title, kind } as SessionTab;
  if (
    kind === 'interaction-resource' &&
    text(value.resourceId) &&
    ['browser', 'computer'].includes(String(value.resourceKind))
  )
    return {
      key: `interaction:${value.resourceId}`,
      title,
      kind,
      resourceId: value.resourceId,
      resourceKind: value.resourceKind as 'browser' | 'computer',
      ...(value.resourceKind === 'computer' && value.desktop === true
        ? { desktop: true as const }
        : {}),
      ...(value.resourceKind === 'browser' && text(value.url) && /^https?:\/\//i.test(value.url)
        ? { url: value.url }
        : {})
    };
  if (kind === 'project-file' && text(value.projectId) && text(value.path, 4096)) {
    let revision: ProjectFileRevision | undefined;
    if (value.revision !== undefined) {
      const saved = value.revision;
      if (
        !object(saved) ||
        typeof saved.version !== 'number' ||
        !Number.isSafeInteger(saved.version) ||
        saved.version < 1 ||
        typeof saved.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(saved.digest)
      )
        return;
      revision = { version: saved.version, digest: saved.digest };
      if (key !== projectFileTabKey(value.projectId, value.path, revision)) return;
    } else if (key.startsWith('project-file-revision:')) {
      return;
    }
    return {
      key,
      title,
      kind,
      projectId: value.projectId,
      path: value.path,
      ...(revision ? { revision } : {}),
      ...(value.preview === true ? { preview: true } : {})
    };
  }
  if (
    (kind === 'git' || kind === 'project-files' || kind === 'project-environment') &&
    text(value.projectId)
  )
    return { key, title, kind, projectId: value.projectId };
  if (kind === 'project-reference' && text(value.projectId) && text(value.materialId))
    return { key, title, kind, projectId: value.projectId, materialId: value.materialId };
  // Session-window main tabs: single fixed instances; the market deep-link seed
  // stays ephemeral and never persists.
  if (kind === 'market' && key === 'market' && text(value.category, 64))
    return { key, title, kind, category: value.category };
  // The materials main tab persists with its section; dropping it here would
  // silently reorder the strip on restore (the ?materials= handler re-appends
  // it at the end). An unknown section only drops the section, never the tab.
  if (kind === 'materials' && key === 'materials')
    return {
      key,
      title,
      kind,
      ...(typeof value.section === 'string' &&
      [
        'self',
        'local',
        'templates',
        'tenant',
        'all',
        'knowledge',
        'memory',
        'highlights',
        'meetings',
        'sources'
      ].includes(value.section)
        ? { section: value.section }
        : {})
    };
  if (
    kind === 'project-details' &&
    key === 'project-details' &&
    (value.projectId === undefined || text(value.projectId, 128)) &&
    (value.tab === undefined || text(value.tab, 64))
  )
    return {
      key,
      title,
      kind,
      ...(typeof value.projectId === 'string' && value.projectId
        ? { projectId: value.projectId }
        : {}),
      ...(typeof value.tab === 'string' && value.tab ? { tab: value.tab } : {})
    };
  // The settings main tab persists with its seeded address; only settings-managed
  // route families qualify so a corrupted address cannot steer the embedded router.
  if (
    kind === 'settings' &&
    key === 'settings' &&
    (value.address === undefined ||
      (text(value.address, 512) && /^\/(settings|notifications|profile)(\/|$|\?|#)/.test(value.address)))
  )
    return {
      key,
      title,
      kind,
      ...(typeof value.address === 'string' && value.address ? { address: value.address } : {})
    };
  // The KeeBot main tab persists with its sub-tab; an unknown one only drops
  // the sub-tab, never the tab.
  if (kind === 'kee' && key === 'kee') {
    const view = typeof value.view === 'string' ? value.view : undefined;
    const known = view !== undefined && keeViews.includes(view as never);
    return {
      key,
      title,
      kind,
      ...(known ? { view } : {})
    };
  }
  if (kind === 'artifact' && text(value.resourceId) && text(value.versionRef))
    return { key, title, kind, resourceId: value.resourceId, versionRef: value.versionRef };
  if (kind === 'document' && object(value.file) && text(value.file.name, 1024)) {
    const { documentId, attachmentId, name } = value.file;
    if (text(documentId)) return { key, title, kind, file: { name, documentId } };
    if (text(attachmentId)) return { key, title, kind, file: { name, attachmentId } };
  }
  if (kind === 'file' && object(value.entry)) {
    const entry = value.entry;
    if (
      text(entry.id) &&
      text(entry.name, 1024) &&
      ['document', 'attachment'].includes(String(entry.kind)) &&
      text(entry.mediaType, 256)
    )
      return {
        key,
        title,
        kind,
        entry: {
          id: entry.id,
          name: entry.name,
          kind: entry.kind as 'document' | 'attachment',
          ...(entry.localFile === true ? { localFile: true as const } : {}),
          ...(entry.localOnly === true ? { localOnly: true as const } : {}),
          ...(typeof entry.parentId === 'string' || entry.parentId === null
            ? { parentId: entry.parentId }
            : {}),
          mediaType: entry.mediaType,
          ...(typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes)
            ? { sizeBytes: entry.sizeBytes }
            : {}),
          version:
            typeof entry.version === 'number' && Number.isFinite(entry.version)
              ? entry.version
              : null,
          ...(typeof entry.updatedAt === 'string' && entry.updatedAt
            ? { updatedAt: entry.updatedAt.slice(0, 64) }
            : {})
        }
      };
  }
}
function editorSubDescriptor(value: unknown): EditorSubTab | undefined {
  const tab = descriptor(value);
  return tab && (tab.kind === 'project-file' || tab.kind === 'project-reference')
    ? (tab as EditorSubTab)
    : undefined;
}
function terminalSubDescriptor(value: unknown): TerminalSubTab | undefined {
  const tab = descriptor(value);
  return tab && tab.kind === 'resource' && tab.provider === 'terminal' ? tab : undefined;
}
function browserSubDescriptor(value: unknown): BrowserSubTab | undefined {
  if (object(value) && value.kind === 'browser' && text(value.key) && text(value.title, 1024))
    return { key: value.key, kind: 'browser', title: value.title };
  const tab = descriptor(value);
  return tab && tab.kind === 'interaction-resource' && tab.resourceKind === 'browser'
    ? (tab as BrowserSubTab)
    : undefined;
}
function dedupedSubs<T extends { key: string }>(
  value: unknown,
  read: (item: unknown) => T | undefined
): T[] | undefined {
  if (!Array.isArray(value)) return;
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of value.slice(0, CONTAINER_SUB_CAP)) {
    const tab = read(item);
    if (!tab || seen.has(tab.key)) continue;
    seen.add(tab.key);
    out.push(tab);
  }
  return out;
}
function readEditorContainer(value: unknown): EditorContainerLayout | undefined {
  if (!object(value)) return;
  const subTabs = dedupedSubs(value.subTabs, editorSubDescriptor);
  if (!subTabs) return;
  const panel = object(value.terminalPanel) ? value.terminalPanel : undefined;
  const panelSubs = dedupedSubs(panel ? panel.subTabs : [], terminalSubDescriptor);
  if (!panelSubs) return;
  const treeSource = object(value.tree) ? value.tree : undefined;
  const keys = new Set([...subTabs, ...panelSubs].map((tab) => tab.key));
  const panelKeys = new Set(panelSubs.map((tab) => tab.key));
  return {
    subTabs,
    activeSub: text(value.activeSub) && keys.has(value.activeSub) ? value.activeSub : null,
    tree: {
      ...(treeSource && positive(treeSource.width) ? { width: treeSource.width } : {}),
      ...(typeof treeSource?.collapsed === 'boolean' ? { collapsed: treeSource.collapsed } : {})
    },
    terminalPanel: {
      open: panel?.open === true,
      ...(panel && positive(panel.height) ? { height: panel.height } : {}),
      subTabs: panelSubs,
      activeSub:
        panel && text(panel.activeSub) && panelKeys.has(panel.activeSub)
          ? panel.activeSub
          : null
    }
  };
}
function readBrowserContainer(value: unknown): BrowserContainerLayout | undefined {
  if (!object(value)) return;
  const subTabs = dedupedSubs(value.subTabs, browserSubDescriptor);
  if (!subTabs) return;
  const keys = new Set(subTabs.map((tab) => tab.key));
  return {
    subTabs,
    activeSub: text(value.activeSub) && keys.has(value.activeSub) ? value.activeSub : null
  };
}
function readTerminalContainer(value: unknown): TerminalContainerLayout | undefined {
  if (!object(value)) return;
  const subTabs = dedupedSubs(value.subTabs, terminalSubDescriptor);
  if (!subTabs) return;
  const keys = new Set(subTabs.map((tab) => tab.key));
  return {
    subTabs,
    activeSub: text(value.activeSub) && keys.has(value.activeSub) ? value.activeSub : null
  };
}
function closedEntryDescriptor(entry: unknown): ClosedEntry | undefined {
  if (!object(entry) || !object(entry.tab) || !isIndex(entry.index) || !Array.isArray(entry.order))
    return;
  const tab = descriptor(entry.tab);
  if (!tab) return;
  const order = entry.order.slice(0, 512).filter((key): key is string => text(key, 512));
  const container =
    entry.container === 'editor' ||
    entry.container === 'browser' ||
    entry.container === 'terminal'
      ? entry.container
      : undefined;
  const panel = entry.panel === 'terminal' && container === 'editor' ? 'terminal' : undefined;
  if (container) {
    const route = workspaceSubRoute(tab);
    if (!route || route.container !== container || route.panel !== panel) return;
  }
  return {
    tab,
    index: entry.index,
    order,
    ...(container ? { container } : {}),
    ...(panel ? { panel } : {})
  };
}
function readClosed(value: unknown): ClosedEntry[] {
  return Array.isArray(value)
    ? value.slice(-30).flatMap((entry) => closedEntryDescriptor(entry) ?? [])
    : [];
}
/** Validates the strict v2 shape; nested tabs found outside containers fail the read. */
function validateV2Layout(value: unknown): WorkspaceLayout | undefined {
  if (!object(value) || value.version !== 2 || !Array.isArray(value.tabs)) return;
  const seen = new Set<string>();
  const decoded = value.tabs.slice(0, 200).flatMap((item) => {
    const tab = descriptor(item);
    if (!tab || seen.has(tab.key)) return [];
    seen.add(tab.key);
    return [tab];
  });
  if (decoded.some((tab) => workspaceSubRoute(tab))) return;
  // The guide is a real tab: switching away must not erase it on reload.
  const guide = decoded.find((tab) => tab.kind === 'start');
  const tabs = decoded.filter((tab) => tab.kind !== 'start' || tab === guide);
  const containers: WorkspaceContainers = {};
  let hasContainers = false;
  if (value.containers !== undefined) {
    if (!object(value.containers)) return;
    if (value.containers.editor !== undefined) {
      const editor = readEditorContainer(value.containers.editor);
      if (!editor) return;
      containers.editor = editor;
      hasContainers = true;
    }
    if (value.containers.browser !== undefined) {
      const browser = readBrowserContainer(value.containers.browser);
      if (!browser) return;
      containers.browser = browser;
      hasContainers = true;
    }
    if (value.containers.terminal !== undefined) {
      const terminal = readTerminalContainer(value.containers.terminal);
      if (!terminal) return;
      containers.terminal = terminal;
      hasContainers = true;
    }
  }
  const subKeys = new Set(containerSubTabs(hasContainers ? containers : undefined).map((tab) => tab.key));
  const knownKey = (key: unknown): key is string =>
    text(key) &&
    (tabs.some((tab) => tab.key === key) ||
      subKeys.has(key) ||
      key === editorContainerKey ||
      key === browserContainerKey ||
      key === terminalContainerKey);
  const active =
    value.active === null || value.active === 'session-agent:coordinator'
      ? null
      : knownKey(value.active)
        ? (value.active as string)
        : (tabs[0]?.key ?? null);
  const lastActive = knownKey(value.lastActive) ? (value.lastActive as string) : undefined;
  return {
    version: 2,
    tabs,
    active,
    ...(hasContainers ? { containers } : {}),
    ...(lastActive !== undefined ? { lastActive } : {}),
    full: Boolean(
      tabs.length && value.active !== 'session-agent:coordinator' && value.full === true
    ),
    ...(typeof value.ratio === 'number' &&
    Number.isFinite(value.ratio) &&
    value.ratio > 0 &&
    value.ratio < 1
      ? { ratio: value.ratio }
      : {}),
    dismissed: Array.isArray(value.dismissed)
      ? [...new Set(value.dismissed.filter((key): key is string => text(key)))].slice(-200)
      : [],
    closed: readClosed(value.closed)
  };
}
type V1Layout = {
  tabs: SessionTab[];
  active: string | null;
  lastActive?: string;
  full: boolean;
  ratio: number | undefined;
  dismissed: string[];
};
/** The flat v1 reader, kept verbatim so legacy layouts migrate instead of vanishing. */
function readV1Layout(value: unknown): V1Layout | undefined {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.tabs)) return;
  const seen = new Set<string>();
  const decoded = value.tabs.slice(0, 200).flatMap((item) => {
    const tab = descriptor(item);
    if (!tab || seen.has(tab.key)) return [];
    seen.add(tab.key);
    return [tab];
  });
  const guide = decoded.find((tab) => tab.kind === 'start');
  const tabs = decoded.filter((tab) => tab.kind !== 'start' || tab === guide);
  const active =
    value.active === null || value.active === 'session-agent:coordinator'
      ? null
      : (tabs.find((tab) => tab.key === value.active)?.key ?? tabs[0]?.key ?? null);
  return {
    tabs,
    active,
    dismissed: Array.isArray(value.dismissed)
      ? [...new Set(value.dismissed.filter((key): key is string => text(key)))].slice(-200)
      : [],
    ...(tabs.some((tab) => tab.key === value.lastActive)
      ? { lastActive: value.lastActive as string }
      : {}),
    full: Boolean(
      tabs.length && value.active !== 'session-agent:coordinator' && value.full === true
    ),
    ratio:
      typeof value.ratio === 'number' &&
      Number.isFinite(value.ratio) &&
      value.ratio > 0 &&
      value.ratio < 1
        ? value.ratio
        : undefined
  };
}
/** v1 → v2: adopt file, browser and terminal tabs into containers; the tree page folds into the files container. */
function migrateV1Layout(old: V1Layout): WorkspaceLayout | undefined {
  const tabs = old.tabs;
  // Flat v1 layouts stacked blank browser tabs; legacy migration keeps one launch page.
  const launch = tabs.find((tab) => tab.kind === 'browser');
  const migrated = tabs.flatMap((tab) =>
    tab.kind !== 'browser' ? [tab] : tab === launch ? [{ ...tab, key: browserNewTabKey }] : []
  );
  const view = normalizeWorkspaceView(migrated, old.active, old.lastActive, undefined);
  const subKeys = new Set(containerSubTabs(view.containers).map((tab) => tab.key));
  const lastActive =
    view.lastActive !== undefined &&
    (view.tabs.some((tab) => tab.key === view.lastActive) || subKeys.has(view.lastActive))
      ? view.lastActive
      : undefined;
  return {
    version: 2,
    tabs: view.tabs,
    active: view.active,
    ...(Object.keys(view.containers).length ? { containers: view.containers } : {}),
    ...(lastActive !== undefined ? { lastActive } : {}),
    full: old.full,
    ...(old.ratio !== undefined ? { ratio: old.ratio } : {}),
    dismissed: old.dismissed,
    closed: []
  };
}
/**
 * Files unification: stored per-project files pages fold into the files container
 * (the former editor container), a container that lost its placeholder regains one,
 * and closed files-page entries are purged so reopening cannot resurrect the page.
 * Idempotent on already unified layouts.
 */
function migrateV2Layout(layout: WorkspaceLayout): WorkspaceLayout {
  const hasFilesPages = layout.tabs.some((tab) => tab.kind === 'project-files');
  const hasPlaceholder = layout.tabs.some((tab) => tab.kind === editorContainerKey);
  const closedFilesPages = Boolean(
    layout.closed?.some((entry) => entry.tab.kind === 'project-files')
  );
  if (!hasFilesPages && !closedFilesPages && hasPlaceholder) return layout;
  const missingPlaceholder = !hasPlaceholder && Boolean(layout.containers?.editor);
  if (!hasFilesPages) {
    const next = missingPlaceholder
      ? { ...layout, tabs: [...layout.tabs, workspaceContainerPlaceholder('editor')] }
      : layout;
    const closed = closedFilesPages
      ? next.closed?.filter((entry) => entry.tab.kind !== 'project-files')
      : next.closed;
    return closed === next.closed ? next : { ...next, closed };
  }
  const removed = new Set(
    layout.tabs.filter((tab) => tab.kind === 'project-files').map((tab) => tab.key)
  );
  const firstFilesPage = layout.tabs.findIndex((tab) => tab.kind === 'project-files');
  const tabs = layout.tabs.filter((tab) => tab.kind !== 'project-files');
  const containers: WorkspaceContainers = { ...(layout.containers ?? {}) };
  const editor = containers.editor ?? emptyEditorContainer();
  containers.editor = editor;
  // The fold always ends with the container on the strip: either it kept its
  // placeholder, or the placeholder returns at the first folded page position.
  if (!hasPlaceholder)
    tabs.splice(Math.min(firstFilesPage, tabs.length), 0, workspaceContainerPlaceholder('editor'));
  // A folded selection returns to the container; the last view resolves to the
  // container's own nested selection so the result stays a write-path fixed point.
  const nestedSelection = editor.subTabs.some((tab) => tab.key === editor.activeSub)
    ? editor.activeSub!
    : editorContainerKey;
  const remapActive = (key: string | null) =>
    key !== null && removed.has(key) ? editorContainerKey : key;
  const remapLastActive = (key: string) => (removed.has(key) ? nestedSelection : key);
  const dismissed = layout.dismissed?.filter((key) => !removed.has(key));
  const closed = closedFilesPages
    ? layout.closed?.filter((entry) => entry.tab.kind !== 'project-files')
    : layout.closed;
  return {
    ...layout,
    tabs,
    containers,
    active: remapActive(layout.active),
    ...(layout.lastActive !== undefined ? { lastActive: remapLastActive(layout.lastActive) } : {}),
    ...(dismissed !== undefined ? { dismissed } : {}),
    ...(closed !== undefined ? { closed } : {})
  };
}
function serializeLayout(layout: WorkspaceLayout): string {
  return JSON.stringify({
    version: 2,
    tabs: layout.tabs.flatMap((tab) => descriptor(tab) ?? []),
    active: layout.active,
    ...(layout.containers && Object.keys(layout.containers).length
      ? { containers: layout.containers }
      : {}),
    ...(layout.lastActive !== undefined ? { lastActive: layout.lastActive } : {}),
    full: layout.full,
    ...(layout.ratio !== undefined ? { ratio: layout.ratio } : {}),
    dismissed: layout.dismissed?.slice(-200),
    ...(layout.closed?.length
      ? { closed: layout.closed.flatMap((entry) => closedEntryDescriptor(entry) ?? []) }
      : {})
  });
}
export function readWorkspaceLayout(scope: string): WorkspaceLayout | undefined {
  try {
    const raw = localStorage.getItem(workspaceLayoutKey(scope));
    if (!raw || raw.length > 512_000) return;
    const value: unknown = JSON.parse(raw);
    const v2 = validateV2Layout(value);
    if (v2) return migrateV2Layout(v2);
    // Corruption fallback chain: re-read as v1, migrate again, else the layout is lost.
    const v1 = readV1Layout(value);
    if (!v1) return;
    const migratedRaw = migrateV1Layout(v1);
    const migrated = migratedRaw ? migrateV2Layout(migratedRaw) : undefined;
    if (!migrated || !validateV2Layout(migrated)) return;
    try {
      localStorage.setItem(workspaceLayoutKey(scope), serializeLayout(migrated));
    } catch {
      /* Persistence of the migrated layout is best-effort; the read still succeeds. */
    }
    return migrated;
  } catch {
    return;
  }
}
export function writeWorkspaceLayout(scope: string, layout: WorkspaceLayoutDraft) {
  try {
    // Accept both the raw nested form (placeholders + containers) and the flat projected
    // form: expand first, then route every tab back into its canonical container.
    const view = projectWorkspaceView(
      layout.tabs,
      layout.active,
      layout.lastActive,
      layout.containers
    );
    const normalized = normalizeWorkspaceView(
      view.tabs,
      view.active,
      view.lastActive,
      layout.containers
    );
    localStorage.setItem(
      workspaceLayoutKey(scope),
      serializeLayout({
        version: 2,
        tabs: normalized.tabs,
        active: normalized.active,
        ...(Object.keys(normalized.containers).length
          ? { containers: normalized.containers }
          : {}),
        ...(normalized.lastActive !== undefined ? { lastActive: normalized.lastActive } : {}),
        full: layout.full === true,
        ...(layout.ratio !== undefined ? { ratio: layout.ratio } : {}),
        dismissed: layout.dismissed?.slice(-200),
        closed: layout.closed
      })
    );
  } catch {
    /* Storage restrictions must not break file editing or closing. */
  }
}
