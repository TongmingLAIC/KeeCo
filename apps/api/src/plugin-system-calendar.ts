import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  systemCalendarRequest,
  type Principal,
  type SystemCalendarPort,
  type SystemCalendarRequest
} from '@keeco/contracts';
import { StandardPluginError } from '@keeco/plugin-platform';
import calendars, {
  type CalendarSource
} from '@keeco/plugins/composition/bindings/calendar.source';
export function systemCalendarSource(): CalendarSource | undefined {
  if (calendars.length > 1) throw new Error('duplicate_calendar_source');
  return calendars[0];
}
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import { PluginUnavailableError } from './plugin-errors.js';

/** The installed Bundle gates the existing host port. OS access still requires
 * an explicit human request and the original agenda resource authorization. */
export function installedSystemCalendar(options: {
  plugin: LocalPluginAuthority;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  port: SystemCalendarPort;
  authorize<T>(
    principal: Principal,
    request: SystemCalendarRequest,
    task: () => Promise<T>
  ): Promise<T>;
}) {
  return async (principal: Principal, installationId: string, input: SystemCalendarRequest) => {
    const calendar = systemCalendarSource();
    if (!calendar) throw new PluginUnavailableError();
    const request = systemCalendarRequest.parse(input);
    const checkOwner = async () => {
      const owner = await options.owner();
      if (
        !owner ||
        principal.kind !== 'local-owner' ||
        principal.ownerId !== owner.ownerId ||
        principal.deviceId !== owner.deviceId ||
        principal.scope.tenantId !== owner.tenantId ||
        principal.scope.userId !== owner.userId
      )
        throw Object.assign(new Error('plugin_forbidden'), { statusCode: 403 });
      return { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' as const };
    };
    const actor = await checkOwner();
    const binding = await options.plugin.resolve(actor, installationId);
    if (!binding) throw new PluginUnavailableError();
    return options.plugin.withCommit(actor, binding, () =>
      options.authorize(principal, request, async () => {
        const revalidate = async () => {
          await checkOwner();
          await options.plugin.assert(actor, binding);
          await options.authorize(principal, request, async () => {});
        };
        return calendar.invoke(options.port, request, revalidate);
      })
    );
  };
}

export function registerInstalledSystemCalendarRoutes(
  app: FastifyInstance,
  options: {
    principalOf(request: FastifyRequest): Principal | null;
    invoke: ReturnType<typeof installedSystemCalendar>;
  }
) {
  app.post('/api/v1/plugins/installations/:id/system-calendar', async (request, reply) => {
    try {
      const principal = options.principalOf(request);
      if (!principal) return reply.code(401).send({ error: { code: 'plugin_unauthenticated' } });
      z.strictObject({}).parse(request.query);
      const { id } = z.strictObject({ id: z.uuidv7() }).parse(request.params);
      return await options.invoke(principal, id, systemCalendarRequest.parse(request.body));
    } catch (error) {
      const calendarCode =
        error instanceof Error &&
        /^system_calendar_(denied|restricted|not-determined|unavailable)$/.test(error.message)
          ? error.message
          : null;
      const status =
        error instanceof ZodError
          ? 400
          : calendarCode
            ? calendarCode.endsWith('unavailable')
              ? 503
              : 409
            : error instanceof StandardPluginError
              ? ['unauthorized', 'not_found'].includes(error.code)
                ? 403
                : 503
              : error &&
                  typeof error === 'object' &&
                  'statusCode' in error &&
                  [400, 403, 503].includes(Number(error.statusCode))
                ? Number(error.statusCode)
                : 503;
      return reply.code(status).send({
        error: {
          code:
            calendarCode ??
            (status === 400
              ? 'plugin_invalid'
              : status === 403
                ? 'plugin_forbidden'
                : 'plugin_unavailable')
        }
      });
    }
  });
}
