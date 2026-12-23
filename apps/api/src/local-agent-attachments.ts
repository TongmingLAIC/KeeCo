import type { FastifyInstance } from 'fastify';
import type { ArtifactService, ArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from './document-attachments.js';
import { type AgentAttachmentRouteOptions } from './agent-attachments.js';
import type { ProductDomains } from './shared-domains.js';

/** The personal byte owner serves the same authenticated attachment contract. */
export function mountLocalAgentAttachments(
  app: FastifyInstance,
  routes: ProductDomains['agentAttachments'],
  service: ArtifactService,
  meta: ArtifactMetaStore,
  extractAttachmentText?: AgentAttachmentRouteOptions['extractAttachmentText'],
  admission?: AgentAttachmentRouteOptions['admission'],
  documentAccess?: AgentAttachmentRouteOptions['documentAccess'],
  publication?: AgentAttachmentRouteOptions['publication'],
  referenceOriginal?: AgentAttachmentRouteOptions['referenceOriginal']
): void {
  const owner = new DocumentHostAttachments(
    service,
    meta,
    admission ? 'retire-on-interruption' : undefined
  );
  routes(
    {
      ...(admission ? { admission } : {}),
      ...(publication ? { publication } : {}),
      ...(referenceOriginal ? { referenceOriginal } : {}),
      ...(documentAccess ? { documentAccess } : {}),
      ...(extractAttachmentText ? { extractAttachmentText } : {}),
      resolveActor: (request) => request.localActor ?? null,
      attachments: {
        read: (actor, id) => owner.read(actor, id),
        async publish(actor, attachment) {
          const result = await owner.publish(actor, attachment);
          // New callers consume the authoritative byte owner's ID.
          return { ...result, id: result.artifactId ?? result.id };
        }
      }
    },
    (mount) =>
      app.register(async (routes) => {
        routes.addContentTypeParser(
          /^multipart\/form-data/i,
          { parseAs: 'buffer', bodyLimit: 30 * 1024 * 1024 },
          (_request, body, done) => done(null, body)
        );
        routes.addHook('onRequest', async (request, reply) => {
          if (request.method === 'POST' && !request.headers.origin)
            return reply
              .code(403)
              .send({ error: { code: 'local_origin_required', message: '需要本机应用来源。' } });
        });
        mount(routes);
      })
  );
}
