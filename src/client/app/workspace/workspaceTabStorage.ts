import { savedText as text, savedObject as object } from '@keeco/shared/pluginUI/workspaceTabs';
import { coreTools, workspaceTabProvider } from './workspaceTabRegistry';
import type { SessionTab } from './useWorkspaceTabs';
import { readResourceTab } from './workspaceResourceRegistry';
import { readPluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';
import { fileEntryKey } from '@keeco/shared/pluginUI/fileNavigation';

export type WorkspaceLayout = {
  tabs: SessionTab[];
  active: string | null;
  full: boolean;
  lastActive?: string;
  ratio?: number;
  /** Explicitly closed resource views must not return through background discovery. */
  dismissed?: string[];
};
export const workspaceLayoutKey = (scope: string) => `keeco:workspace-layout:v1:${scope}`;
/** Persist resource descriptors only. Never serialize draft text, HTML or signed download URLs. */
function descriptor(value: unknown): SessionTab | undefined {
  if (!object(value) || !text(value.kind) || !text(value.key) || !text(value.title, 1024)) return;
  const { key, title, kind } = value;
  if (
    kind === 'session-agent' &&
    value.memberKey !== 'coordinator' &&
    text(value.memberKey, 512) &&
    key === 'session-agent:' + value.memberKey
  )
    return { kind, key, memberKey: value.memberKey, title };
  if (kind === 'plugin') return readPluginWorkspaceTab(value);
  if (kind === 'resource') return readResourceTab(value);
  if (coreTools.includes(kind)) return { key, title, kind } as SessionTab;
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
  try {
    const restored = workspaceTabProvider(kind)?.descriptor({ ...value, key, title, kind });
    if (restored?.kind === kind && text(restored.key) && text(restored.title, 1024))
      return restored;
  } catch {
    // A broken plugin descriptor must not discard other open tabs.
    return;
  }
}
export function readWorkspaceLayout(scope: string): WorkspaceLayout | undefined {
  try {
    const raw = localStorage.getItem(workspaceLayoutKey(scope));
    if (!raw || raw.length > 512_000) return;
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.version !== 1 || !Array.isArray(value.tabs)) return;
    const seen = new Set<string>();
    let activeKey = value.active;
    let lastActive = value.lastActive;
    const decoded = value.tabs.slice(0, 200).flatMap((item) => {
      const tab = descriptor(item);
      if (!tab) return [];
      if (tab.kind === 'file' && tab.entry.localFile && tab.key === 'attachment:' + tab.entry.id) {
        const key = fileEntryKey(tab.entry);
        if (activeKey === tab.key) activeKey = key;
        if (lastActive === tab.key) lastActive = key;
        tab.key = key;
      }
      if (seen.has(tab.key)) return [];
      seen.add(tab.key);
      return [tab];
    });
    // The guide is a real tab: switching away must not erase it on reload.
    const guide = decoded.find((tab) => tab.kind === 'start');
    const tabs = decoded.filter((tab) => tab.kind !== 'start' || tab === guide);
    const active =
      activeKey === null || activeKey === 'session-agent:coordinator'
        ? null
        : (tabs.find((tab) => tab.key === activeKey)?.key ?? tabs[0]?.key ?? null);
    return {
      tabs,
      active,
      dismissed: Array.isArray(value.dismissed)
        ? [...new Set(value.dismissed.filter((key): key is string => text(key)))].slice(-200)
        : [],
      ...(tabs.some((tab) => tab.key === lastActive) ? { lastActive: lastActive as string } : {}),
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
  } catch {
    return;
  }
}
export function writeWorkspaceLayout(scope: string, layout: WorkspaceLayout) {
  try {
    localStorage.setItem(
      workspaceLayoutKey(scope),
      JSON.stringify({
        version: 1,
        ...layout,
        dismissed: layout.dismissed?.slice(-200),
        tabs: layout.tabs.flatMap((tab) => descriptor(tab) ?? [])
      })
    );
  } catch {
    /* Storage restrictions must not break file editing or closing. */
  }
}
