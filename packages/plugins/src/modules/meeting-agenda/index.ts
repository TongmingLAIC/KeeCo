import type { PersonalCalendars } from '../../composition/slots/personal.connection.js';
import type { ResourceEvaluator } from '@keeco/identity';
import { startAgendaReminderPump, type AgendaReminderPort } from './reminder-pump.js';
import type { Context, Plugin } from '@keeco/cordis';
import {
  createAgendaService,
  type AgendaInvocation,
  type AgendaService,
  type AgendaServiceOptions
} from './service.js';
export * from './service.js';
export { agendaSyncFailure } from './sync-failure.js';
export * from './store.js';
export * from './external-calendars.js';
export * from './mutations.js';
export * from './links.js';
export * from './meeting-port.js';
export { createAgendaStore } from './sql-store.js';
declare module '@keeco/cordis' {
  interface Context {
    meetingAgenda: AgendaService;
  }
}
export const MEETING_AGENDA_PLUGIN_VERSION = '0.1.0';
export function createMeetingAgendaPlugin(
  options: AgendaServiceOptions & {
    calendarConnections?: ReadonlyMap<string, PersonalCalendars>;
    evaluator?: ResourceEvaluator;
    reminders?: AgendaReminderPort;
    backgroundInvocation?: () => Promise<AgendaInvocation>;
    calendarAccount?: () => Promise<string | null>;
  }
): Plugin.Object {
  return {
    name: 'keeco-meeting-agenda',
    provide: ['meetingAgenda'],
    inject: options.evaluator ? ['authorization'] : [],
    apply(ctx: Context) {
      if (options.evaluator)
        ctx.effect(() => ctx.authorization.evaluator('agenda', options.evaluator!));
      const feishu = options.feishu ?? options.calendarConnections?.get('feishu')?.calendar;
      const calendars = options.calendarConnections?.get('tencent-meeting');
      const tencentMeeting = options.tencentMeeting ?? calendars?.calendar;
      const tencentCli = options.tencentCli ?? calendars?.cli;
      const service = createAgendaService({
        ...options,
        ...(feishu ? { feishu } : {}),
        ...(tencentMeeting ? { tencentMeeting } : {}),
        ...(tencentCli ? { tencentCli } : {})
      });
      ctx.effect(() => {
        let stopped = false;
        let flight: Promise<void> | undefined;
        const tick = () => {
          if (
            stopped ||
            flight ||
            (!feishu && !tencentMeeting && !tencentCli && !options.externalCalendars) ||
            !options.calendarAccount
          )
            return;
          flight = (async () => {
            const accountId = await options.calendarAccount!();
            if (!stopped && accountId) {
              const current = options.backgroundInvocation
                ? service.forInvocation(await options.backgroundInvocation())
                : service;
              await current.syncCalendars(accountId);
            }
          })()
            .catch(() => {})
            .finally(() => {
              flight = undefined;
            });
        };
        const timer = setInterval(tick, 60_000);
        timer.unref();
        const reminders = options.reminders
          ? startAgendaReminderPump(service, options.reminders, options.backgroundInvocation)
          : undefined;
        return async () => {
          stopped = true;
          clearInterval(timer);
          service.dispose();
          await flight;
          await reminders?.dispose();
        };
      });
      ctx.provide('meetingAgenda', service);
    }
  };
}

export * from './reminder-pump.js';
export * from './tools.js';
