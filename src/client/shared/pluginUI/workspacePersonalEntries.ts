import type { MemoryEntryChange, PersonalMemoryEntry } from '@keeco/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { optionalContribution } from './discovery';
export interface PersonalEntries {
  usePersonalEntries(
    identity: readonly (string | undefined)[],
    enabled: boolean
  ): UseQueryResult<PersonalMemoryEntry[]>;
  usePersonalEntryChange(
    refresh: () => Promise<unknown>,
    close: () => void
  ): {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    mutate: (change: MemoryEntryChange) => void;
  };
  memoryScopeHref(kind: 'project', id: string): string;
  personalEntryError(error: unknown): string;
  memoryPluginKey: string;
}
const entries = optionalContribution<PersonalEntries>(
  'workspace.personalEntries',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.personalEntries.ts',
    { eager: true, import: 'default' }
  )
);
export const memoryScopeHref = entries?.memoryScopeHref;
export const memoryPluginKey = entries?.memoryPluginKey;
export const personalEntryError = entries?.personalEntryError;
export const usePersonalEntries = entries?.usePersonalEntries ?? (() => undefined);
export const usePersonalEntryChange = entries?.usePersonalEntryChange ?? (() => undefined);
