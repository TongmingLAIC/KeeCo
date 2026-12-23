import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { StandardActor } from '@keeco/plugin-platform';
import { z } from 'zod';
import {
  capabilitySubmission,
  CommunityError,
  CommunityIdentityUntrusted,
  directoryQuery,
  facetsQuery,
  type LinkeeCommunity
} from '@keeco/plugins/composition/libraries/community/client';

export type CommunityAccess = { actor: StandardActor; service: LinkeeCommunity };
export type ResolveCommunity = (
  request: FastifyRequest,
  mode?: 'installed' | 'use'
) => Promise<CommunityAccess | null>;

export function registerCommunityPluginCatalog(app: FastifyInstance, resolve: ResolveCommunity) {
  app.register(async (routes) => {
    routes.setErrorHandler((cause: Error, request, reply) => {
      if (cause instanceof CommunityIdentityUntrusted)
        return reply.code(cause.status).send({
          error: { code: 'community_identity_untrusted', message: cause.message },
          settingsUrl: cause.settingsUrl
        });
      if (cause instanceof CommunityError)
        return reply
          .code(cause.status)
          .send({ error: { code: 'community_request_failed', message: cause.message } });
      if (cause instanceof z.ZodError)
        return reply
          .code(400)
          .send({ error: { code: 'invalid_request', message: '请求字段无效。' } });
      request.log.error({ name: cause.name }, 'Community request failed');
      return reply
        .code(503)
        .send({ error: { code: 'community_unavailable', message: '灵玑社区暂不可用。' } });
    });
    async function requireAccess(request: FastifyRequest) {
      const access = await resolve(request);
      if (!access) throw new CommunityError(403, '请先在插件中心启用灵玑社区。');
      return access;
    }
    routes.addHook('onSend', async (_, reply) => {
      reply.header('cache-control', 'no-store');
    });
    routes.get('/api/v1/plugins/markets/community', async (request) => {
      const { actor, service } = await requireAccess(request);
      const { items: plugins, total } = await service.search(
        actor,
        directoryQuery.parse(request.query)
      );
      return { configured: true, total, plugins };
    });
    routes.get('/api/v1/plugins/markets/community/facets', async (request) => {
      const { actor, service } = await requireAccess(request);
      return service.facets(actor, facetsQuery.parse(request.query));
    });
    routes.get('/api/v1/linkee-community', async (request) => {
      const { mode } = z
        .object({ mode: z.enum(['installed', 'use']).optional() })
        .parse(request.query);
      const access = await resolve(request, mode);
      return access ? access.service.status(access.actor) : { enabled: false };
    });
    routes.post('/api/v1/linkee-community/authorize', async (request) => {
      const { actor, service } = await requireAccess(request);
      // The community site validates returnTo against its origin allowlist; a URL shape
      // check here only rejects malformed input early.
      const { returnTo } = z
        .object({ returnTo: z.string().url().optional() })
        .parse(request.body ?? {});
      return service.beginAuthorization(actor, false, true, { returnTo });
    });
    routes.post('/api/v1/linkee-community/rotate', async (request) => {
      const { actor, service } = await requireAccess(request);
      return service.rotate(actor);
    });
    routes.post('/api/v1/linkee-community/disconnect', async (request) => {
      const { actor, service } = await requireAccess(request);
      return service.disconnect(actor);
    });
    routes.post('/api/v1/linkee-community/contributions', async (request, reply) => {
      const { actor, service } = await requireAccess(request);
      const input = capabilitySubmission.parse(request.body);
      if (input.expectedTeamId) throw new CommunityError(403, '请使用企业管理端发布团队内容。');
      return reply.code(201).send(await service.submitCapability(actor, input));
    });
    routes.get('/api/v1/linkee-community/contributions', async (request) => {
      const { actor, service } = await requireAccess(request);
      const { kind, sourceId, key } = z
        .strictObject({
          kind: z.enum(['agent', 'plugin']),
          sourceId: z.string().min(1).max(256),
          key: z.string().max(64).optional()
        })
        .parse(request.query);
      return { review: await service.capabilityReview(actor, kind, sourceId, key) };
    });
  });
}
