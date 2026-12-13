import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
  preValidationAsyncHookHandler
} from 'fastify';
import { z, type ZodType } from 'zod';
import { arkConnectionApiPath, arkConnectionPresets, arkModelServiceId } from '../contracts.js';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import {
  CatalogError,
  providerCreateSchema,
  type CatalogActor,
  type ModelCatalogService
} from '@keeco/model-gateway';
import type { ArkModelConnection } from './authorization.js';

const authorizationSchema = z.strictObject({ preset: z.enum(arkConnectionPresets) });
const importSchema = z.strictObject({
  id: z.uuid(),
  profile: z.string().min(1).max(128),
  providerKey: providerCreateSchema.shape.providerKey
});

/** The host's catalog HTTP conventions: error mapping, body parsing and query identifiers. */
export interface ArkRouteHttp {
  handleCatalogRequest<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    action: () => Promise<T>
  ): Promise<FastifyReply | T>;
  parseBody<T>(schema: ZodType<T>, request: FastifyRequest, reply: FastifyReply): T | null;
  requireQueryId(request: FastifyRequest, reply: FastifyReply, name: 'id'): string | null;
}

export function registerArkConnectionRoutes(
  app: FastifyInstance,
  options: {
    ark: ArkModelConnection | undefined;
    service: Pick<ModelCatalogService, 'createProvider'>;
    actor(request: FastifyRequest): Promise<CatalogActor>;
    addOwnScope: preValidationAsyncHookHandler;
    captureSourceAuthor: preHandlerAsyncHookHandler;
    http: ArkRouteHttp;
  }
) {
  const { ark, service, actor, addOwnScope, captureSourceAuthor } = options;
  const { handleCatalogRequest, parseBody, requireQueryId } = options.http;
  const ownScope = { preValidation: addOwnScope };
  app.get(arkConnectionApiPath, ownScope, async (request, reply) => {
    const who = await actor(request);
    reply.header('cache-control', 'private, no-store');
    return { data: { available: Boolean(ark && who.userId) } };
  });
  if (!ark) return;
  app.addHook('onClose', async () => ark.close());
  app.post(`${arkConnectionApiPath}/authorize`, ownScope, async (request, reply) => {
    const body = parseBody(authorizationSchema, request, reply);
    if (!body) return reply;
    const who = await actor(request);
    reply.header('cache-control', 'private, no-store');
    return handleCatalogRequest(request, reply, async () => ({
      data: ark.start(who, body.preset)
    }));
  });
  app.get(`${arkConnectionApiPath}/authorize`, ownScope, async (request, reply) => {
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    const who = await actor(request);
    reply.header('cache-control', 'private, no-store');
    return handleCatalogRequest(request, reply, async () => ({ data: ark.view(who, id) }));
  });
  app.post(`${arkConnectionApiPath}/authorize/cancel`, ownScope, async (request, reply) => {
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    const who = await actor(request);
    return handleCatalogRequest(request, reply, async () => {
      ark.cancel(who, id);
      return { data: { canceled: true } };
    });
  });
  app.post(
    `${arkConnectionApiPath}/import`,
    { ...ownScope, preHandler: captureSourceAuthor },
    async (request, reply) => {
      const body = parseBody(importSchema, request, reply);
      if (!body) return reply;
      const who = await actor(request);
      reply.header('cache-control', 'private, no-store');
      return handleCatalogRequest(request, reply, async () => {
        const provider = await ark.importProfile(
          who,
          body.id,
          body.profile,
          (id, profile, apiKey) => {
            const preset = setupProviders().find(
              (item) => item.id === id && item.modelService.id === arkModelServiceId
            );
            if (!preset)
              throw new CatalogError(
                'modelhub_protocol_unsupported',
                422,
                '当前宿主未登记该方舟端点。'
              );
            return service.createProvider(who, {
              providerKey: body.providerKey,
              name: preset.label,
              alias: profile.project || profile.name,
              baseUrl: preset.baseUrl,
              apiKey
            });
          }
        );
        return reply.code(201).send({ data: provider });
      });
    }
  );
}
