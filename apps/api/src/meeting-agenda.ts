import { PluginUnavailableError } from './plugin-errors.js';
import type { FastifyInstance, FastifyRequest, FastifyError, FastifyReply } from 'fastify';
import type { AgendaService, AgendaInvocation } from '@keeco/plugins/agenda';
import { RouteError } from '@keeco/contracts/host-route';
import { agendaRoutes, type AgendaRouteContext } from '@keeco/contracts/agenda-routes';
import { mountHostRoutes } from './host-routes.js';

const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, agendaPublicMessage: message });

/** Host authentication remains authoritative; renderer input cannot claim native notification evidence. */
export function mountMeetingAgenda(
  app: FastifyInstance,
  resolve: (
    request: FastifyRequest
  ) => AgendaService | undefined | Promise<AgendaService | undefined>,
  accountFor: (request: FastifyRequest) => string | undefined,
  invocationFor?: (request: FastifyRequest) => AgendaInvocation | null
) {
  const errorHandler = (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    const trusted = error as FastifyError & { agendaPublicMessage?: string };
    if (!trusted.agendaPublicMessage) return reply.send(error);
    return reply.code(trusted.statusCode ?? 500).send({
      error: {
        code: trusted.code ?? 'agenda_request_failed',
        message: trusted.agendaPublicMessage,
        requestId: request.id
      }
    });
  };
  async function service(request: FastifyRequest) {
    const current = await resolve(request);
    if (!current) throw new PluginUnavailableError('日程插件');
    const invocation = invocationFor?.(request);
    return invocation ? current.forInvocation(invocation) : current;
  }
  function account(request: FastifyRequest) {
    const id = accountFor(request);
    if (!id) throw fail(401, '需要有效账号。');
    return id;
  }
  app.get<{ Params: { sessionId: string } }>(
    '/api/v1/meeting-agenda/sessions/:sessionId',
    { errorHandler },
    async (request) =>
      (await service(request)).sessionMeeting(account(request), request.params.sessionId)
  );
  app.get('/api/v1/meeting-agenda/project', { errorHandler }, async (request) =>
    (await service(request)).project(account(request))
  );
  const failure = (error: unknown): RouteError => {
    const trusted = error as FastifyError & { agendaPublicMessage?: string };
    if (!trusted?.agendaPublicMessage) throw error;
    return new RouteError(
      trusted.statusCode ?? 500,
      trusted.code ?? 'agenda_request_failed',
      trusted.agendaPublicMessage
    );
  };
  mountHostRoutes(app, agendaRoutes, {
    context: (request): AgendaRouteContext => ({
      agenda() {
        const accountId = account(request);
        return {
          snapshot: async (range) => (await service(request)).snapshot(accountId, undefined, range),
          async capabilities() {
            // The same account validation as data reads; availability is not public.
            const current = await service(request);
            await current.available(accountId);
            return current.capabilities();
          },
          due: async () => (await service(request)).due(accountId),
          mutateEvent: async (sourceId, eventId, mutation) =>
            (await service(request)).mutateEvent(accountId, sourceId, eventId, mutation),
          createPersonalEvent: async (commandKey, event) =>
            (await service(request)).createPersonalEvent(accountId, commandKey, event),
          dismiss: async (eventId, until) =>
            (await service(request)).dismiss(accountId, eventId, until),
          async connected(input) {
            const current = await service(request);
            switch (input.action) {
              case 'connect-tencent-meetings': {
                const source = await current.connectProviderCalendar(
                  accountId,
                  'tencent-meeting',
                  input.connectionId,
                  'tencent-cli-meetings'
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
                  event: await current.createEvent(
                    accountId,
                    input.sourceId,
                    input.commandKey,
                    input.event
                  )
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
        };
      }
    }),
    invalid: () => new RouteError(400, 'agenda_request_failed', '日程操作参数无效。'),
    crossOrigin: () => new RouteError(403, 'agenda_request_failed', '需要有效应用来源。'),
    failure
  });
}
