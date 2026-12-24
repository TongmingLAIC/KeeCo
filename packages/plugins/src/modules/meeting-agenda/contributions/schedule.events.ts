import type { ScheduleProvider } from '../../../composition/slots/schedule.events.js';
import {
  agendaRegistration,
  createAgendaStore,
  createAgendaMeetingPort,
  agendaTools
} from '../capabilities/agenda.services.js';
import { linkedAgendaOverlaps } from '../occurrences.js';
export default {
  order: 10,
  value: {
    current: (context) => context.get('meetingAgenda'),
    store: createAgendaStore,
    register: agendaRegistration,
    sessions: createAgendaMeetingPort,
    overlaps: linkedAgendaOverlaps,
    tools: (context, ...args) => agendaTools(() => context.get('meetingAgenda'), ...args)
  } satisfies ScheduleProvider
};
