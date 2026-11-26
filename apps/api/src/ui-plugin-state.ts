import { createUIPluginStateReader } from '@keeco/plugins/composition/ui-state';
import type { Composition } from '@keeco/plugins/composition';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PluginClientModule } from '@keeco/contracts';

type HostBinding = ReturnType<ReturnType<typeof createUIPluginStateReader>>['bindings'][number];

/** Read-only Loader facts; these never grant execution or management rights. */
export function registerUIPluginState(
  app: FastifyInstance,
  options: {
    authenticated(request: FastifyRequest): boolean;
    snapshot: Composition['snapshot'];
    clientBindings?(
      request: FastifyRequest,
      host: readonly HostBinding[]
    ): Promise<{ pluginKey: string; version: string; generation: string }[]>;
    clientModules?(request: FastifyRequest): Promise<PluginClientModule[]>;
  }
) {
  // Protocol incarnation, not an entity ID; changes on backend restart.
  const incarnation = randomBytes(12).toString('hex');
  const snapshot = createUIPluginStateReader(incarnation, options.snapshot);
  app.get('/api/v1/ui-plugins', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!options.authenticated(request))
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: 'Authentication required.' } });
    const { bindings } = snapshot();
    const [clients, modules] = await Promise.all([
      options.clientBindings?.(request, bindings),
      options.clientModules?.(request)
    ]);
    for (const client of clients ?? [])
      bindings.push({ ...client, active: true, generation: `${incarnation}:${client.generation}` });
    return { bindings, ...(modules && { modules }) };
  });
}
