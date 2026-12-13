import {
  createUIPluginStateReader,
  uiPluginStateRoute,
  type UIPluginBinding
} from '@keeco/plugins/composition/ui-state';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import type { Composition } from '@keeco/plugins/composition';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PluginClientModule } from '@keeco/contracts';

/** Read-only Loader facts; these never grant execution or management rights. */
export function registerUIPluginState(
  app: FastifyInstance,
  options: {
    authenticated(request: FastifyRequest): boolean;
    snapshot: Composition['snapshot'];
    clientBindings?(
      request: FastifyRequest,
      host: readonly UIPluginBinding[]
    ): Promise<{ pluginKey: string; version: string; generation: string }[]>;
    clientModules?(request: FastifyRequest): Promise<PluginClientModule[]>;
  }
) {
  // Protocol incarnation, not an entity ID; changes on backend restart.
  const incarnation = randomBytes(12).toString('hex');
  const snapshot = createUIPluginStateReader(incarnation, options.snapshot);
  mountHostRoutes(app, [uiPluginStateRoute], {
    context(request) {
      if (!options.authenticated(request))
        throw new RouteError(401, 'authentication_required', 'Authentication required.');
      return {
        snapshot,
        async host(bindings) {
          const [clients, modules] = await Promise.all([
            options.clientBindings?.(request, bindings),
            options.clientModules?.(request)
          ]);
          for (const client of clients ?? [])
            bindings.push({
              ...client,
              active: true,
              generation: `${incarnation}:${client.generation}`
            });
          return modules;
        }
      };
    },
    invalid: () => new RouteError(400, 'invalid_request', 'Invalid request.'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
}
