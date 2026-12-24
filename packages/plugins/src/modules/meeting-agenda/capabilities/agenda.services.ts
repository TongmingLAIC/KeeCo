export { dispatchConnectedAgenda } from '../host/connected.js';
import type { PluginRegistration } from '../../../composition/mount.js';
import { createMeetingAgendaPlugin } from '@keeco/plugins/agenda';
export {
  agendaEventMutationSchema,
  agendaSyncFailure,
  agendaTools,
  agendaWriteUnconfirmed,
  createAgendaMeetingPort,
  createAgendaStore,
  createMeetingAgendaPlugin,
  extractMeetingLinks
} from '@keeco/plugins/agenda';
export type {
  AgendaEventMutation,
  AgendaInvocation,
  AgendaService,
  AgendaServiceOptions,
  AgendaSnapshotReader,
  AgendaStore,
  ExternalAgendaCalendars
} from '@keeco/plugins/agenda';

export function agendaRegistration(
  ...args: Parameters<typeof createMeetingAgendaPlugin>
): PluginRegistration {
  return { name: '@keeco/plugins/agenda', plugin: createMeetingAgendaPlugin(...args) };
}
