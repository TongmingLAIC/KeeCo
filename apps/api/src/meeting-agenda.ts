import { PluginUnavailableError } from './plugin-errors.js';
import type { FastifyInstance, FastifyRequest, FastifyError, FastifyReply } from 'fastify';
import type {
  AgendaAccess as AgendaService,
  AgendaInvocation
} from '@keeco/plugins/composition/libraries/calendar/agenda';
import scheduleProviders, {
  type ScheduleProvider
} from '@keeco/plugins/composition/bindings/schedule.events';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
export const scheduleProvider = () =>
  optionalProvider<ScheduleProvider>(scheduleProviders, 'schedule.events');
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
        const routes = async () => {
          const current = await resolve(request);
          if (!current) throw new PluginUnavailableError('日程插件');
          return current.routes(accountId, invocationFor?.(request) ?? undefined);
        };
        return {
          snapshot: async (...args) => (await routes()).snapshot(...args),
          capabilities: async () => (await routes()).capabilities(),
          due: async () => (await routes()).due(),
          mutateEvent: async (...args) => (await routes()).mutateEvent(...args),
          createPersonalEvent: async (...args) => (await routes()).createPersonalEvent(...args),
          dismiss: async (...args) => (await routes()).dismiss(...args),
          connected: async (...args) => (await routes()).connected(...args)
        };
      }
    }),
    invalid: () => new RouteError(400, 'agenda_request_failed', '日程操作参数无效。'),
    crossOrigin: () => new RouteError(403, 'agenda_request_failed', '需要有效应用来源。'),
    failure
  });
}
