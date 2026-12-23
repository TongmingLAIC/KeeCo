import type { FastifyInstance } from 'fastify';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { SkillError, type SkillService } from '@keeco/skills';
import type { PluginResourceServices } from '@keeco/plugins/composition';
import type { SkillPublicationSource } from '@keeco/plugins/composition/libraries/publication/skill';
import { agentAuthoringPrincipal } from './agent-store-publication.js';
import { resolvePluginResourcePrincipal } from './plugin-resources.js';
import { sameOrigin } from './management-credentials.js';

export function registerSkillStorePublication(
  app: FastifyInstance,
  skills: SkillService,
  source: SkillPublicationSource,
  services: PluginResourceServices,
  current: () => PluginResourceServices | undefined
) {
  app.post(
    '/api/v1/skill/revisions/:id/plugin-publications',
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
        body: {
          type: 'object',
          required: ['idempotencyKey'],
          properties: {
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
            visibility: { type: 'string', enum: ['owner', 'public'] },
            composition: {
              type: 'object',
              required: ['contains'],
              // Preserve unknown declarations for the strict source parser to reject.
              additionalProperties: true,
              properties: {
                contains: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 7,
                  items: {
                    type: 'object',
                    required: ['key', 'itemId', 'versionId'],
                    additionalProperties: true,
                    properties: {
                      key: { type: 'string', minLength: 1, maxLength: 120 },
                      itemId: { type: 'string', minLength: 1 },
                      versionId: { type: 'string', minLength: 1 }
                    }
                  }
                }
              }
            },
            enterpriseId: { type: 'string' }
          },
          additionalProperties: false
        }
      }
    },
    async (request, reply) => {
      try {
        if (current() !== services) throw new AppStoreError('app_store_unavailable');
        const principal = agentAuthoringPrincipal(request),
          authenticated = resolvePluginResourcePrincipal(request);
        if (!principal || !authenticated) throw new AppStoreError('app_store_unauthenticated');
        if (!request.localActor && !sameOrigin(request))
          throw new AppStoreError('app_store_forbidden');
        if (principal.kind !== 'account' && principal.kind !== 'local-owner')
          throw new AppStoreError('app_store_forbidden');
        const body = request.body as {
          idempotencyKey: string;
          visibility?: 'owner' | 'public';
          enterpriseId?: string;
          composition?: Parameters<SkillPublicationSource['publish']>[0]['composition'];
        };
        const enterpriseId = (request.query as { enterpriseId?: string }).enterpriseId;
        if (body.enterpriseId !== undefined && body.enterpriseId !== enterpriseId)
          throw new AppStoreError('app_store_invalid');
        const owner = await services.management.resolveOwner(authenticated, enterpriseId);
        const revisionId = (request.params as { id: string }).id;
        await skills.getRevision(principal.scope.tenantId, revisionId);
        return await source.publish({
          principal,
          owner,
          tenantId: principal.scope.tenantId,
          revisionId,
          idempotencyKey: body.idempotencyKey,
          visibility: body.visibility ?? 'owner',
          ...(body.composition !== undefined ? { composition: body.composition } : {})
        });
      } catch (error) {
        const code =
          error instanceof AppStoreError || error instanceof SkillError
            ? error.code
            : 'app_store_unavailable';
        const status =
          code === 'app_store_unauthenticated'
            ? 401
            : code === 'app_store_forbidden'
              ? 403
              : code === 'app_store_invalid'
                ? 400
                : code === 'app_store_unavailable'
                  ? 503
                  : code === 'skill_not_found' || code === 'revision_not_found'
                    ? 404
                    : 409;
        return reply.code(status).send({
          error: {
            code,
            message: error instanceof Error ? error.message : 'Skill publication unavailable.'
          }
        });
      }
    }
  );
}
