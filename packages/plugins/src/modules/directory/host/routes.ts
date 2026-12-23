import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApplicationInvocation } from '@keeco/contracts';
import { RouteError } from '@keeco/contracts/host-route';
import {
  PersonalContacts,
  personalContactInvalid,
  personalContactRefusal,
  personalContactRoutes,
  type PersonalContactRouteContext
} from '@keeco/plugins/directory';
import { mountHostRoutes } from '../../../composition/host-routes.js';

function failure(error: unknown): RouteError {
  const refusal = personalContactRefusal(error);
  if (!refusal) throw error;
  return refusal;
}

export function registerPersonalContactRoutes(
  app: FastifyInstance,
  options: {
    service: PersonalContacts;
    resolve(
      request: FastifyRequest
    ): Promise<{ ownerId: string; invocation: ApplicationInvocation } | null>;
  }
) {
  mountHostRoutes(app, personalContactRoutes, {
    async context(request): Promise<PersonalContactRouteContext> {
      let access: Awaited<ReturnType<typeof options.resolve>>;
      try {
        access = await options.resolve(request);
      } catch (error) {
        throw failure(error);
      }
      if (!access) throw new RouteError(401, 'authentication_required', '身份暂不可用。');
      const contacts = options.service.forInvocation(access.invocation);
      const { ownerId } = access;
      return {
        list: (input) => contacts.list(ownerId, input),
        create: (input) => contacts.create(ownerId, input),
        update: (id, input) => contacts.update(ownerId, id, input),
        remove: (id, input) => contacts.remove(ownerId, id, input)
      };
    },
    invalid: personalContactInvalid,
    failure,
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
}
