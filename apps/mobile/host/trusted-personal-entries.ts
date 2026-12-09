import { mobilePersonalPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  PersonalContactRepository,
  personalContactsMigration,
  type ContactRow
} from '@keeco/plugins/directory/personal-repository';
import {
  personalContactInvalid,
  personalContactRefusal,
  personalContactRoutes,
  type PersonalContactRouteContext
} from '@keeco/plugins/directory/personal-routes';
import {
  agendaCapabilityRoute,
  agendaCommandOperations,
  agendaCommandRoute,
  agendaDueRoute,
  agendaSnapshotRoute,
  type AgendaRouteContext
} from '@keeco/contracts/agenda-routes';
import { applyMeetingAgendaSchema, applyNotificationsSchema } from '@keeco/local-schema';
import { createAgendaStore } from '@keeco/plugins/agenda/store';
import { personalAgenda } from '@keeco/plugins/agenda/personal';
import {
  NotificationService,
  SqlNotificationStore,
  notificationRoutes,
  type NotificationRouteContext
} from '@keeco/plugins/notifications/portable';
import { sqliteEngine } from '@keeco/storage/driver';
import { openTrustedBuiltin, type TrustedBuiltinInput } from './trusted-builtin-plugin.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import { RouteError } from '@keeco/contracts/host-route';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';

const invalid = {
  ok: false,
  status: 400,
  code: 'personal_input_invalid',
  message: '请输入有效的内容。'
} as const;

function failure(error: unknown) {
  const publicError = error instanceof Error && 'statusCode' in error;
  return {
    ok: false,
    status: publicError ? Number(error.statusCode) : 409,
    code: 'personal_application_failed',
    message: publicError ? error.message : '内容或权限已变化，请重新打开后重试。'
  } as const;
}
export async function openTrustedPersonalApplications(input: TrustedBuiltinInput) {
  await input.driver.migrate('personal_contacts', 1, [
    { script: true, sql: personalContactsMigration }
  ]);
  await applyMeetingAgendaSchema(input.driver);
  await applyNotificationsSchema(input.driver);
  const applications = new Map<string, Awaited<ReturnType<typeof openTrustedBuiltin>>>();
  for (const domain of ['directory', 'agenda', 'notifications'] as const) {
    applications.set(
      domain,
      await openTrustedBuiltin({
        ...input,
        domain,
        destination: { directory: '本机通讯录', agenda: '本机日程', notifications: '本机通知' }[
          domain
        ]
      })
    );
  }
  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of notificationRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<NotificationRouteContext>(route, {
        payload: mobilePersonalPayloads[route.operation],
        invalid,
        failure,
        async context() {
          const { owner, driver } = await applications
            .get('notifications')!
            .admit(route.capability);
          const service = new NotificationService(new SqlNotificationStore(sqliteEngine(driver)));
          const { tenantId, userId } = owner.scope;
          return {
            list: (limit) => service.list(tenantId, userId, limit),
            markRead: (id) => service.markRead(tenantId, userId, id)
          };
        }
      })
    );
  for (const route of personalContactRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<PersonalContactRouteContext>(route, {
        payload: mobilePersonalPayloads[route.operation],
        invalid: refused(personalContactInvalid()),
        failure: (error) =>
          refused(
            personalContactRefusal(error) ??
              // An unnamed failure here is the host withdrawing this application's admission.
              new RouteError(409, 'directory_access_denied', '内容或权限已变化，请重新打开后重试。')
          ),
        async context() {
          const { owner, driver } = await applications.get('directory')!.admit(route.capability);
          const repo = new PersonalContactRepository(
            async (sql, values) =>
              (await driver.query(sql.replace(/\bsubject_id\b/g, 'owner_id'), values))
                .rows as unknown as ContactRow[]
          );
          return {
            list: (input) => repo.list(owner.ownerId, input),
            create: (input) => repo.create(owner.ownerId, input),
            update: (id, input) => repo.update(owner.ownerId, id, input),
            remove: (id, input) => repo.remove(owner.ownerId, id, input.expectedRevision)
          };
        }
      })
    );
  const agenda = <T>(
    capability: string,
    action: (service: ReturnType<typeof personalAgenda>, ownerId: string) => Promise<T>
  ) =>
    applications
      .get('agenda')!
      .admit(capability)
      .then(async ({ owner, driver }) => {
        await applyMeetingAgendaSchema(driver);
        const store = createAgendaStore(sqliteEngine(driver), { personalCalendar: true });
        return store.coordinate(owner.ownerId, () => action(personalAgenda(store), owner.ownerId));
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
          agenda('agenda.events.update', (service, owner) => service.dismiss(owner, eventId, until))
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
