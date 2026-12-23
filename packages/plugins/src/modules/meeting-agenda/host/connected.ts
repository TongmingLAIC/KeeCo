import type { AgendaRoutePort } from '@keeco/contracts/agenda-routes';
import type { AgendaService } from '../index.js';

export async function dispatchConnectedAgenda(
  current: ReturnType<AgendaService['forInvocation']>,
  accountId: string,
  input: Parameters<NonNullable<AgendaRoutePort['connected']>>[0]
): Promise<unknown> {
  switch (input.action) {
    case 'connect-tencent-meetings': {
      if (!current.tencentCli)
        throw Object.assign(new Error('日历连接不可用'), {
          statusCode: 503,
          agendaPublicMessage: '日历连接不可用'
        });
      const source = await current.connectProviderCalendar(
        accountId,
        'tencent-meeting',
        input.connectionId,
        current.tencentCli.calendarId
      );
      await current.syncCalendar(accountId, source.id);
      return { source };
    }
    case 'parse-invitation':
      return current.parseInvitation(accountId, {
        text: input.text,
        timeZone: input.timeZone
      });
    case 'save-invitation':
      return current.saveInvitation(accountId, input.commandKey, input.draft);
    case 'discover-calendars':
      return current.discoverCalendars(accountId);
    case 'connect-calendars':
      return current.connectCalendars(accountId, input.calendars);
    case 'connect-caldav-calendar': {
      const source = await current.connectProviderCalendar(
        accountId,
        input.provider,
        input.connectionId,
        input.calendarId
      );
      await current.syncCalendar(accountId, source.id);
      return { source };
    }
    case 'connect-feishu-calendar': {
      const source = await current.connectFeishuCalendar(
        accountId,
        input.connectionId,
        input.calendarId
      );
      await current.syncCalendar(accountId, source.id);
      return { source };
    }
    case 'sync-calendar':
      await current.syncCalendar(accountId, input.sourceId);
      return { synced: true };
    case 'open-project':
      return current.project(accountId, true);
    case 'create-event':
      return {
        event: await current.createEvent(accountId, input.sourceId, input.commandKey, input.event)
      };
    case 'create-source':
      return {
        source: await current.createSource(accountId, {
          provider: input.provider,
          label: input.label
        })
      };
    case 'set-enabled':
      return {
        source: await current.setEnabled(accountId, input.sourceId, input.enabled)
      };
    case 'import':
      return {
        event: await current.ingest(accountId, input.sourceId, input.event, 'manual')
      };
    case 'join':
      return current.join(accountId, input.eventId);
    case 'open-meeting':
      return current.openMeeting(accountId, input.eventId);
    case 'prepare-meeting':
      return current.prepareMeeting(accountId, input.eventId);
    case 'launch-meeting':
      return current.launchMeeting(accountId, input.eventId, input.sessionId);
  }
}
