import type { AgendaOverlap } from '@keeco/shared/pluginUI/agendaOverlap';
import { linkedAgendaOverlaps } from '../../occurrences';
const value = linkedAgendaOverlaps;
export default { value: value satisfies AgendaOverlap };
