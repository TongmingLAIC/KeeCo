import {
  createUIPluginStateReader,
  uiPluginStateRoute,
  type UIPluginBinding
} from '@keeco/plugin-platform/composition/portable';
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
    clientAliases?: ReadonlyMap<string, string>;
    clientBindings?(
      request: FastifyRequest,
      host: readonly UIPluginBinding[]
    ): Promise<{ pluginKey: string; version: string; generation: string }[]>;
    clientModules?(
      request: FastifyRequest
    ): Promise<{ modules: PluginClientModule[]; replacements: ReadonlySet<string> }>;
  }
) {
  // Protocol incarnation, not an entity ID; changes on backend restart.
  const incarnation = randomBytes(12).toString('hex');
  mountHostRoutes(app, [uiPluginStateRoute], {
    context(request) {
      if (!options.authenticated(request))
        throw new RouteError(401, 'authentication_required', 'Authentication required.');
      const entries = options.snapshot();
      return {
        snapshot: createUIPluginStateReader(incarnation, () => entries),
        async host(bindings) {
          const [clients, assets] = await Promise.all([
            options.clientBindings?.(request, bindings),
            options.clientModules?.(request)
          ]);
          for (const client of clients ?? [])
            bindings.push({
              ...client,
              active: true,
              generation: `${incarnation}:${client.generation}`
            });
          if (assets?.replacements.size) {
            const aliases = new Map(options.clientAliases);
            for (const { name, runtime } of entries)
              if (runtime?.ui) aliases.set(name, runtime.key);
            // Only registered host identities can transfer a legacy UI name to a sealed module.
            for (const module of assets.modules) {
              if (!assets.replacements.has(module.installationId)) continue;
              const pluginKey = aliases.get(module.moduleId);
              if (!pluginKey) continue;
              const { installationId, moduleId, generation, version } = module;
              for (let i = bindings.length - 1; i >= 0; i--)
                if (bindings[i]!.pluginKey === pluginKey && !bindings[i]!.installationId)
                  bindings.splice(i, 1);
              bindings.push({
                pluginKey,
                installationId,
                moduleId,
                generation,
                version,
                active: true
              });
            }
          }
          return assets?.modules;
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
