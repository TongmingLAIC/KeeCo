import type { PersonalMemoryEntry } from '@keeco/contracts';
import { optionalContribution } from './discovery';
export type ReadCollaborationPreference = (
  entry: PersonalMemoryEntry
) => { scene: string; label: string; details: string } | undefined;
export const parseCollaborationPreference = optionalContribution<ReadCollaborationPreference>(
  'memory.preferences',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/memory.preferences.ts',
    { eager: true, import: 'default' }
  )
);
