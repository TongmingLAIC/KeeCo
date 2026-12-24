import type {
  MobileHost,
  MobileEntry as TrustedEntryHandler
} from '../../../composition/slots/mobile.host.js';
import { mobilePersonalPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  agendaCapabilityRoute,
  agendaCommandOperations,
  agendaCommandRoute,
  agendaDueRoute,
  agendaSnapshotRoute,
  type AgendaRouteContext
} from '@keeco/contracts/agenda-routes';
import { applyMeetingAgendaSchema } from '@keeco/local-schema';
import { createAgendaStore } from '../sql-store.js';
import { personalAgenda } from '../personal.js';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  mobileApplicationFailure as failure,
  trustedRouteEntry
} from '@keeco/plugin-platform/composition/portable';

export default {
  order: 10,
  value: {
    domain: 'agenda',
    application: true,

    local: {
      destination: '本机日程',
      prepare: applyMeetingAgendaSchema,
      async probe(driver) {
        await driver.query('SELECT 1 FROM meeting_agenda_events LIMIT 1');
      },
      open(application) {
        const entries = new Map<string, TrustedEntryHandler>();
        const agenda = <T>(
          capability: string,
          action: (service: ReturnType<typeof personalAgenda>, ownerId: string) => Promise<T>
        ) =>
          application.admit(capability).then(async ({ owner, driver }) => {
            await applyMeetingAgendaSchema(driver);
            const store = createAgendaStore(sqliteEngine(driver), { personalCalendar: true });
            return store.coordinate(owner.ownerId, () =>
              action(personalAgenda(store), owner.ownerId)
            );
          });
        const agendaMount = {
          invalid: {
            ok: false,
            status: 400,
            code: 'agenda_request_failed',
            message: '日程操作参数无效。'
          },
          failure(error: unknown) {
            const trusted = error as {
              agendaPublicMessage?: string;
              statusCode?: number;
              code?: string;
            } | null;
            return trusted?.agendaPublicMessage
              ? ({
                  ok: false,
                  status: trusted.statusCode ?? 500,
                  code: trusted.code ?? 'agenda_request_failed',
                  message: trusted.agendaPublicMessage
                } as const)
              : failure(error);
          },
          context: async (): Promise<AgendaRouteContext> => ({
            agenda: () => ({
              snapshot: (range) =>
                agenda('agenda.events.read', (service, owner) => service.snapshot(owner, range)),
              capabilities: () =>
                agenda('agenda.events.read', async () => ({
                  manualCreate: true,
                  externalSourcesAvailable: false,
                  meetingSession: false,
                  nativeLaunch: false,
                  textParsing: false,
                  nativeReminders: 'unavailable'
                })),
              due: () => agenda('agenda.events.read', (service, owner) => service.due(owner)),
              mutateEvent: (sourceId, eventId, mutation) =>
                agenda('agenda.events.update', async (service, owner) => ({
                  event: await service.mutate(owner, sourceId, eventId, mutation),
                  synchronization: 'complete'
                })),
              createPersonalEvent: (commandKey, event) =>
                agenda('agenda.events.create', (service, owner) =>
                  service.create(owner, commandKey, event)
                ),
              dismiss: (eventId, until) =>
                agenda('agenda.events.update', (service, owner) =>
                  service.dismiss(owner, eventId, until)
                )
            })
          })
        } as const;
        for (const route of [agendaSnapshotRoute, agendaCapabilityRoute, agendaDueRoute])
          entries.set(
            route.operation,
            trustedRouteEntry<AgendaRouteContext>(route, {
              ...agendaMount,
              payload: mobilePersonalPayloads[route.operation]
            })
          );
        for (const [operation, action] of Object.entries(agendaCommandOperations) as [
          keyof typeof agendaCommandOperations,
          string
        ][])
          entries.set(
            operation,
            trustedRouteEntry<AgendaRouteContext>(agendaCommandRoute, {
              ...agendaMount,
              payload: mobilePersonalPayloads[operation],
              request: (payload) => ({ body: { action, ...payload } })
            })
          );
        return { entries };
      }
    }
  } satisfies MobileHost
};
