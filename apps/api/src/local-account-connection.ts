import {
  accountConnectionRoutes,
  accountConnectionUnauthenticated,
  type AccountConnectionRouteContext,
  type DeviceAuthorizationFlow
} from '@keeco/execution-plane';
import { RouteError } from '@keeco/contracts/host-route';
import { PluginUnavailableError } from './plugin-errors.js';
import { mountHostRoutes } from './host-routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export function registerLocalAccountConnection(
  app: FastifyInstance,
  deps: {
    flow(): DeviceAuthorizationFlow;
    installed(): boolean;
    prepare(request: FastifyRequest): Promise<void>;
    actor(request: FastifyRequest): { ownerId?: string } | null;
    coordinate<T>(work: () => Promise<T>): Promise<T>;
  }
) {
  mountHostRoutes(app, accountConnectionRoutes, {
    context(request): AccountConnectionRouteContext {
      const ownerId = deps.actor(request)?.ownerId;
      if (!ownerId) throw accountConnectionUnauthenticated();
      return {
        ownerId,
        flow: deps.flow,
        installed: deps.installed,
        coordinate: async (work) => {
          await deps.prepare(request);
          return deps.coordinate(work);
        },
        hostFailure: (error) => error instanceof PluginUnavailableError
      };
    },
    invalid: () => new RouteError(400, 'invalid_authorization', '授权码格式无效。'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
}
