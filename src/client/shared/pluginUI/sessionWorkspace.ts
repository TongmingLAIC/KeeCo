import type { PluginWorkspaceTab } from './workspace';
import type { ReactNode } from 'react';
import type { AgentInputComposerCommand } from './composer';
import type { ProjectFileHost, ProjectFileRevision } from './fileNavigation';

export interface SessionHomeBinding {
  commands?: readonly AgentInputComposerCommand[];
  overlay?: ReactNode;
  error?: string;
  prefill?: { text: string; files?: File[]; attachmentIds?: string[]; key: string };
  clear?(): void;
}

export interface WorkspaceTabTypes {
  plugin: PluginWorkspaceTab;
}
export type ContributedTab = WorkspaceTabTypes[keyof WorkspaceTabTypes];
export interface TabIdentity {
  key: string;
  kind: string;
  title: string;
}
export type RegisterFileGuard = (
  key: string,
  guard?: () => boolean | Promise<boolean>,
  canReplacePreview?: () => boolean
) => void;
export interface CapabilityProjectSeed {
  title: string;
  source: { kind: 'plugin'; id: string } | { kind: 'skill'; id: string; revisionId: string };
}
export interface SessionWorkspaceHost {
  workspaceScope: string;
  sessionId?: string;
  liveRunId?: string;
  projectId: string | null;
  currentProjectId?: string | null;
  mobile: boolean;
  localMobile: boolean;
  enabled: boolean;
  tabs: {
    tabs: readonly TabIdentity[];
    active?: string | null;
    open: (tab: ContributedTab, options?: { replacePreviewKey?: string }) => void;
    relocateTabs: (
      kind: ContributedTab['kind'],
      scope: string,
      source: string,
      destination: string
    ) => void;
    closeMany: (keys: string[]) => void;
  };
  workspaceGuards: {
    register: RegisterFileGuard;
    canClose: (key: string) => Promise<boolean>;
    canReplacePreview: (key: string) => boolean;
  };
  readRevision?: (file: ProjectFileRevision & { projectId: string; path: string }) => void;
  createSession?: (body: {
    commandKey: string;
    projectId: string;
    title: string;
  }) => Promise<{ sessionId: string }>;
  beforeNavigate?: () => boolean | void;
  onError: (error: string) => void;
  onAsk: (text: string, files?: File[], attachmentIds?: string[], hide?: boolean) => void;
}

export interface SessionWorkspaceContribution {
  kinds: readonly ContributedTab['kind'][];
  useWorkspace(host: SessionWorkspaceHost): SessionWorkspaceBinding;
}
export interface SessionWorkspaceBinding {
  commands?: readonly AgentInputComposerCommand[];
  fileHost?: ProjectFileHost;
  effects?: ReactNode;
  overlay?: ReactNode;
  desktopOnly?(tab: TabIdentity): boolean;
  renderTab?(tab: TabIdentity, actionsContainer: HTMLElement | null): ReactNode;
  guide?(open: (tab: ContributedTab) => void): {
    primaryAction?: { label: string; onClick: () => void };
    openChanges?: () => void;
    extraActions?: { key: string; label: string; onClick: () => void }[];
  };
}
