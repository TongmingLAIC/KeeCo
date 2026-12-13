import type { FastifyInstance } from 'fastify';
import { RouteError } from '@keeco/contracts/host-route';
import {
  runtimeModeRoutes,
  type RuntimeModeReadiness,
  type RuntimeModeRouteContext
} from '@keeco/plugins/agents';
import { requestActor } from './host.js';
import { mountHostRoutes } from './host-routes.js';

export { nativeRuntimeModeReadiness } from '@keeco/plugins/agents';

export interface RuntimeModeRouteOptions {
  /** A mode the host cannot execute stays listed, unavailable with its reason. */
  resolveReadiness: (principal: {
    tenantId: string;
    userId: string;
  }) => Promise<RuntimeModeReadiness> | RuntimeModeReadiness;
}

export function registerRuntimeModeRoutes(
  app: FastifyInstance,
  options: RuntimeModeRouteOptions
): void {
  mountHostRoutes(app, runtimeModeRoutes, {
    context(request): RuntimeModeRouteContext {
      const principal = requestActor(request);
      if (!principal) throw new RouteError(401, 'E100002', 'Authentication required');
      const { tenantId, userId } = principal;
      return { tenantId, userId, readiness: () => options.resolveReadiness({ tenantId, userId }) };
    },
    invalid: () => new RouteError(400, 'invalid_request', 'Invalid request'),
    failure(error) {
      throw error;
    }
  });
}
