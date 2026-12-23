import { createContext, type ReactNode } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/** A UI descriptor only. Neither a module URL nor a resource authorization. */
export interface PluginWorkspaceTab {
  key: string;
  kind: 'plugin';
  pluginKey: string;
  view: string;
  version: 1;
  title: string;
}

export interface PluginWorkspaceHost {
  active: string | null;
  open: (tab: PluginWorkspaceTab) => void;
  attach?: (tab: PluginWorkspaceTab, presentation: 'foreground' | 'background') => void;
  hideIfActive: (key: string) => void;
}

/** Current trusted bindings supplied by the owning session; no second plugin inventory. */
export interface SessionWorkspaceContribution {
  pluginKey: string;
  view: string;
  render: () => ReactNode;
}

export type WorkspaceFile =
  { documentId: string; name: string } | { attachmentId: string; name: string; mediaType: string };
export type FileReady = (file: WorkspaceFile) => Promise<boolean>;
export const WorkspaceFileReady = createContext<FileReady | undefined>(undefined);

export function readPluginWorkspaceTab(input: unknown): PluginWorkspaceTab | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  const text = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= max;
  if (
    value.kind !== 'plugin' ||
    value.version !== 1 ||
    !text(value.key, 2048) ||
    !text(value.title, 1024) ||
    !text(value.pluginKey, 256) ||
    !text(value.view, 256)
  )
    return;
  const { key, title, pluginKey, view } = value;
  return { key, kind: 'plugin', pluginKey, view, version: 1, title };
}

export function PluginWorkspaceSurface({
  tab,
  contributions,
  onFileReady,
  unavailable
}: {
  tab: PluginWorkspaceTab;
  contributions: readonly SessionWorkspaceContribution[];
  onFileReady?: FileReady;
  unavailable?: ReactNode;
}) {
  const matches = contributions.filter(
    (entry) => entry.pluginKey === tab.pluginKey && entry.view === tab.view
  );
  // Ambiguous or missing bindings must never execute another plugin's view.
  if (tab.version !== 1 || matches.length !== 1)
    return unavailable ?? <div role="status">{interfaceCopy('视图暂不可用')}</div>;
  return (
    <WorkspaceFileReady.Provider value={onFileReady}>
      {matches[0].render()}
    </WorkspaceFileReady.Provider>
  );
}
