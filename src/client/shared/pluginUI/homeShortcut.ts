export type HomeShortcutStatus = 'ready' | 'loading' | 'unavailable';

export interface HomeWorkspaceShortcut {
  entry: string;
  scopeHref(): string;
  useStatus?(): HomeShortcutStatus;
}

export interface HomeShortcut {
  packageKey: string;
  icon?: string;
  recommended?: boolean;
  acceptsMentions?: boolean;
  workspace?: HomeWorkspaceShortcut;
}
