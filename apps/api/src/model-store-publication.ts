import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import {
  CatalogError,
  type CatalogActor,
  type ModelDescriptorRevisionService
} from '@keeco/model-gateway';
import type { PluginResourceServices } from '@keeco/plugins/composition';
import type { ModelPublicationSource } from '@keeco/plugins/composition/libraries/publication/model';
import type { ModelRootSourceAuthority } from './model-store-authority.js';
import { agentAuthoringPrincipal } from './agent-store-publication.js';
import { resolvePluginResourcePrincipal } from './plugin-resources.js';
import { sameOrigin } from './management-credentials.js';
export function registerModelStorePublication(
  app: FastifyInstance,
  options: {
    source: ModelPublicationSource;
    descriptors: ModelDescriptorRevisionService;
    authority: ModelRootSourceAuthority;
    services: PluginResourceServices;
    current: () => PluginResourceServices | undefined;
    actor: (request: FastifyRequest) => CatalogActor | Promise<CatalogActor>;
  }
) {
  for (const operation of ['descriptor-revisions', 'store-publications'] as const) {
    app.post(
      `/api/v1/models/:id/${operation}`,
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', minLength: 1 } },
            additionalProperties: false
          },
          querystring: {
            type: 'object',
            properties: { enterpriseId: { type: 'string', minLength: 1 } },
            additionalProperties: false
          },
          body:
            operation === 'descriptor-revisions'
              ? { type: 'object', additionalProperties: false }
              : {
                  type: 'object',
                  required: ['descriptorRevisionId', 'idempotencyKey'],
                  properties: {
                    descriptorRevisionId: { type: 'string', minLength: 1 },
                    idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
                    visibility: { type: 'string', enum: ['owner', 'public'] },
                    enterpriseId: { type: 'string', minLength: 1 }
                  },
                  additionalProperties: false
                }
        }
      },
      async (request, reply) => {
        try {
          if (options.current() !== options.services)
            throw new AppStoreError('app_store_unavailable');
          const principal = agentAuthoringPrincipal(request),
            authenticated = resolvePluginResourcePrincipal(request);
          if (!principal || !authenticated) throw new AppStoreError('app_store_unauthenticated');
          if (!request.localActor && !sameOrigin(request))
            throw new AppStoreError('app_store_forbidden');
          const body = request.body as {
            descriptorRevisionId: string;
            idempotencyKey: string;
            visibility?: 'owner' | 'public';
            enterpriseId?: string;
          };
          const enterpriseId = (request.query as { enterpriseId?: string }).enterpriseId;
          if (body.enterpriseId !== undefined && body.enterpriseId !== enterpriseId)
            throw new AppStoreError('app_store_invalid');
          const modelId = (request.params as { id: string }).id;
          const actor = {
            ...(await options.actor(request)),
            managementScope: enterpriseId ? ('platform' as const) : ('own' as const)
          };
          const author = await options.authority.author(request, actor);
          if (!author) throw new AppStoreError('app_store_forbidden');
          await options.source.authorizeResource(principal, actor.tenantId, modelId, author.owner);
          if (operation === 'descriptor-revisions') {
            const revision = await options.descriptors.capture(author, modelId);
            return reply.code(201).send({
              descriptorRevisionId: revision.id,
              descriptorDigest: revision.digest,
              publicDescriptor: revision.publicDescriptor
            });
          }
          const owner = await options.services.management.resolveOwner(authenticated, enterpriseId);
          return await options.source.publish({
            principal,
            owner,
            tenantId: actor.tenantId,
            modelId,
            descriptorRevisionId: body.descriptorRevisionId,
            idempotencyKey: body.idempotencyKey,
            visibility: body.visibility ?? 'owner'
          });
        } catch (error) {
          const code =
            error instanceof AppStoreError || error instanceof CatalogError
              ? error.code
              : 'app_store_unavailable';
          const status =
            error instanceof CatalogError
              ? error.httpStatus
              : code === 'app_store_unauthenticated'
                ? 401
                : code === 'app_store_forbidden'
                  ? 403
                  : code === 'app_store_invalid'
                    ? 400
                    : code === 'app_store_unavailable'
                      ? 503
                      : 409;
          return reply.code(status).send({ error: { code, message: code } });
        }
      }
    );
  }
}
