import type { LucideIcon } from 'lucide-react';
import type { ContributedTab, TabIdentity } from './sessionWorkspace';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Tool providers augment this set with their declared keys.
export interface WorkspaceToolTypes {}
export type WorkspaceTool = keyof WorkspaceToolTypes;
export type WorkspaceToolTab = TabIdentity & { kind: WorkspaceTool };
export type SavedTab = Record<string, unknown> & TabIdentity;

export const savedText = (value: unknown, max = 2048): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
export const savedObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export interface TabPresentation {
  icon?: LucideIcon;
  fileName?: string;
  label?: string;
  description?: string;
  actionBar?: boolean;
  site?: URL | null;
  handlesLoadFailure?: boolean;
  replaceable?: boolean;
  preview?: boolean;
}
export interface WorkspaceTabContribution {
  kinds: readonly (ContributedTab['kind'] | WorkspaceTool)[];
  tools?: readonly { kind: WorkspaceTool; title: string; menuLabel: string; multiple?: boolean }[];
  // The same projection must strip ephemeral fields on both save and restore.
  descriptor(input: SavedTab): ContributedTab | WorkspaceToolTab | undefined;
  present?(tab: TabIdentity, peers: readonly TabIdentity[]): TabPresentation;
  updateLocation?(tab: TabIdentity, url: string): ContributedTab | undefined;
  relocate?(
    tab: TabIdentity,
    scope: string,
    source: string,
    destination: string
  ): ContributedTab | undefined;
}
