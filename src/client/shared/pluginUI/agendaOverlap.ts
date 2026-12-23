import type { AgendaSnapshot, AgendaEvent } from '@keeco/contracts';
import { optionalContribution } from './discovery';
export type AgendaOverlap = (
  snapshot: AgendaSnapshot,
  eventIds: readonly string[]
) => { matchedIds: string[]; overlaps: AgendaEvent[] };
export const linkedAgendaOverlaps = optionalContribution<AgendaOverlap>(
  'agenda.overlap',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/agenda.overlap.ts',
    { eager: true, import: 'default' }
  )
);
