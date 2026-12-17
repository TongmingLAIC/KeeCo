import { repositoryComparisonReferenceSchema } from '@keeco/contracts';
import { repositoryComparisonTab } from './repositoryComparisonTab';
import type { SessionTab } from './useWorkspaceTabs';
import { readResourceTab } from './workspaceResourceRegistry';
import { repositoryReviewReferenceSchema } from '@keeco/contracts';
import { repositoryReviewTab } from './repositoryReviewTab';
import { readPluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';
import { projectFileTabKey, type ProjectFileRevision } from '@keeco/shared/pluginUI/fileNavigation';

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
const text = (value: unknown, max = 2048): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Persist resource descriptors only. Never serialize draft text, HTML or signed download URLs. */
function descriptor(value: unknown): SessionTab | undefined {
  if (!object(value) || !text(value.key) || !text(value.title, 1024)) return;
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
export function readWorkspaceLayout(scope: string): WorkspaceLayout | undefined {
  try {
    const raw = localStorage.getItem(workspaceLayoutKey(scope));
    if (!raw || raw.length > 512_000) return;
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.version !== 1 || !Array.isArray(value.tabs)) return;
    const seen = new Set<string>();
    const decoded = value.tabs.slice(0, 200).flatMap((item) => {
      const tab = descriptor(item);
      if (!tab || seen.has(tab.key)) return [];
      seen.add(tab.key);
      return [tab];
    });
    // The guide is a real tab: switching away must not erase it on reload.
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
