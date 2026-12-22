import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DeviceDiscoveryScanSchema } from '@keeco/contracts';
import { DeviceDiscoveryError, type DeviceDiscoveryService } from '@keeco/connections';
type Discovery = Pick<DeviceDiscoveryService, 'addresses' | 'scan'>;

/** Mounted only by the trusted local backend; discovery is not a cloud forwarding API. */
export function registerDeviceDiscoveryRoutes(
  app: FastifyInstance,
  deps: {
    actor(request: FastifyRequest): { ownerId?: string } | null;
    discovery(request: FastifyRequest): Discovery | undefined | Promise<Discovery | undefined>;
  }
) {
  const prefix = '/api/v1/connectors/devices/discovery';
  for (const action of ['interfaces', 'scan'] as const) {
    app.post(`${prefix}/${action}`, async (request, reply) => {
      if (!deps.actor(request)?.ownerId) return reply.code(401).send();
      if (request.headers.origin !== `${request.protocol}://${request.host}`)
        return reply.code(403).send();
      reply.header('cache-control', 'no-store');
      const input = action === 'scan' ? DeviceDiscoveryScanSchema.safeParse(request.body) : null;
      if (input && !input.success)
        return reply.code(400).send({ error: { code: 'discovery_invalid_request' } });
      const discovery = await deps.discovery(request);
      if (!discovery) return reply.code(503).send({ error: { code: 'discovery_unavailable' } });
      const controller = new AbortController();
      const abort = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      try {
        if (!input) return { addresses: discovery.addresses() };
        const result = await discovery.scan(input.data, controller.signal);
        if (!deps.actor(request)?.ownerId) return reply.code(401).send();
        return result;
      } catch (error) {
        if (!(error instanceof DeviceDiscoveryError)) throw error;
        const status =
          error.code === 'discovery_invalid_request'
            ? 400
            : error.code === 'discovery_busy'
              ? 409
              : 503;
        return reply.code(status).send({ error: { code: error.code } });
      } finally {
        request.raw.removeListener('aborted', abort);
        reply.raw.removeListener('close', abort);
      }
    });
  }
}
