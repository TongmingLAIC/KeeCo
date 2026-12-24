import type { AgendaRecording } from '@keeco/shared/pluginUI/agendaRecording';
import { MeetingAgendaHandoff, hasPendingAgendaRecording } from '../index';
const value = { MeetingAgendaHandoff, hasPendingAgendaRecording };
export default { value: value satisfies AgendaRecording };
