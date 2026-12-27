import recordProviders, {
  type SessionRecordProvider
} from '@keeco/plugins/composition/bindings/session.records';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
export const recordProvider = () =>
  optionalProvider<SessionRecordProvider>(recordProviders, 'session.records');
import { PluginUnavailableError } from './plugin-errors.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  MeetingActor,
  SessionRecordAccess as MeetingService
} from '@keeco/plugins/composition/libraries/recordings';
import { DocumentError } from '@keeco/document';
import { personalDataOwnerId } from '@keeco/identity';
import type { MeetingActionSelection } from '@keeco/contracts';
import { RouteError } from '@keeco/contracts/host-route';
import { meetingRoutes, type MeetingRouteContext } from '@keeco/contracts/meeting-routes';
import type { Host } from './host.js';
import { mountHostRoutes } from './host-routes.js';

/** Authentication stays in the host; each call resolves the current plugin. */
export function sessionMeetings(
  host: Pick<Host, 'principal'>,
  resolve: (
    request?: FastifyRequest
  ) => MeetingService | undefined | Promise<MeetingService | undefined>
) {
  const resolveActor = (request: FastifyRequest): MeetingActor | null => host.principal(request);
  const service = async (request?: FastifyRequest) => {
    const current = await resolve(request);
    if (!current) throw new PluginUnavailableError('会议插件');
    return current;
  };
  return {
    mount(app: FastifyInstance) {
      app.get<{ Querystring: { after?: string } }>(
        '/api/v1/meeting-research',
        async (request, reply) => {
          reply.header('cache-control', 'private, no-store');
          const actor = resolveActor(request);
          if (!actor) throw Object.assign(new Error('需要有效账号。'), { statusCode: 401 });
          return (await service(request)).overview(actor, request.query.after);
        }
      );
      mountHostRoutes(app, meetingRoutes, {
        context(request): MeetingRouteContext {
          const actor = resolveActor(request);
          if (!actor) throw Object.assign(new Error('需要有效账号。'), { statusCode: 401 });
          return {
            catalog: async (query) => (await service(request)).catalog(actor, query),
            get: async (sessionId, history) =>
              (await service(request)).get(actor, sessionId, history),
            async command(sessionId, command) {
              try {
                return await (await service(request)).command(actor, sessionId, command);
              } catch (error) {
                if (
                  error instanceof DocumentError &&
                  ['document_not_found', 'document_invalid'].includes(error.code)
                )
                  throw Object.assign(new Error('录音附件不可用或无权访问。'), {
                    statusCode: error.code === 'document_invalid' ? 400 : 404
                  });
                throw error;
              }
            }
          };
        },
        invalid: () => new RouteError(400, 'INVALID_REQUEST', '请求内容无效，请检查后重试。'),
        crossOrigin: () =>
          new RouteError(403, 'INVALID_REQUEST', '请求来源不受支持，请从当前页面重试。'),
        failure(error) {
          throw error;
        }
      });
    },
    async withAction<T>(
      request: FastifyRequest,
      subjectId: string,
      selection: MeetingActionSelection,
      consume: (
        point: import('@keeco/contracts').MeetingDigest['actions'][number],
        origin: import('@keeco/contracts').MeetingActionPosition
      ) => Promise<T>
    ) {
      const actor = resolveActor(request);
      if (!actor) throw Object.assign(new Error('需要有效身份。'), { statusCode: 401 });
      return (await service(request)).withAction(actor, subjectId, selection, consume);
    },
    /** The same for a caller the kernel identified, with a refusal in words for that person. */
    async withOwnAction<T>(
      actor: MeetingActor,
      selection: MeetingActionSelection,
      consume: (
        point: import('@keeco/contracts').MeetingDigest['actions'][number],
        origin: import('@keeco/contracts').MeetingActionPosition
      ) => Promise<T>
    ): Promise<T> {
      try {
        const meetings = await service();
        return await meetings.withAction(actor, personalDataOwnerId(actor), selection, consume);
      } catch (error) {
        if (
          error instanceof Error &&
          'statusCode' in error &&
          !('applicationPublicMessage' in error)
        )
          Object.assign(error, { applicationPublicMessage: error.message });
        throw error;
      }
    },
    async notices(actor: MeetingActor, sessionId: string) {
      const current = await resolve();
      if (!current) return [];
      return current.notices(actor, sessionId);
    },
    async context(actor: MeetingActor, sessionId: string): Promise<readonly string[]> {
      // Optional plugin context must not become a dependency of ordinary chat.
      const current = await resolve();
      if (!current) return [];
      try {
        return await current.context(actor, sessionId);
      } catch (error) {
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 503)
          return [];
        throw error;
      }
    }
  };
}

export type SessionMeetings = ReturnType<typeof sessionMeetings>;
