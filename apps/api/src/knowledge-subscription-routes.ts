import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LocalActor } from './app-core.js';
import {
  KnowledgeSubscriptionError,
  type KnowledgeSubscriptionPlans
} from '@keeco/plugins/knowledge-subscription/host/plans';

export function registerKnowledgePlanRoutes(
  app: FastifyInstance,
  plans: KnowledgeSubscriptionPlans
) {
  const owner = (actor: LocalActor | null) => {
    if (!actor) throw new KnowledgeSubscriptionError('请先登录。', 401);
    return actor;
  };
  const options = {
    errorHandler(error: Error, request: FastifyRequest, reply: FastifyReply) {
      if (!(error instanceof KnowledgeSubscriptionError)) throw error;
      return reply.code(error.statusCode).send({
        error: {
          code: 'knowledge_subscription_request',
          message: error.message,
          requestId: request.id
        }
      });
    }
  };
  app.post('/api/v1/knowledge-subscription/sources/preview', options, (request) =>
    plans.preview(owner(request.localActor), request.body, request.signal)
  );
  app.post('/api/v1/knowledge-subscription/sources', options, (request) =>
    plans.addSource(owner(request.localActor), request.body)
  );
  app.get('/api/v1/knowledge-subscription/plans', options, (request) =>
    plans.list(owner(request.localActor))
  );
  app.post('/api/v1/knowledge-subscription/plans', options, (request) =>
    plans.save(owner(request.localActor), request.body)
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/knowledge-subscription/plans/:id/update',
    options,
    (request) => plans.save(owner(request.localActor), request.body, request.params.id)
  );
  app.get('/api/v1/knowledge-subscription/speech-prefs', options, (request) =>
    plans.speechPrefs(owner(request.localActor))
  );
  app.post('/api/v1/knowledge-subscription/speech-prefs', options, (request) =>
    plans.saveSpeechPrefs(owner(request.localActor), request.body)
  );
  app.get('/api/v1/knowledge-subscription/speech-defaults', options, () => plans.speechDefaults());
}

/** Authorized TTS model list for the plugin page voice picker. */
export function registerKnowledgeTtsModelsRoute(
  app: FastifyInstance,
  ttsModels: (actor: LocalActor) => Promise<
    Array<{ modelId: string; name: string; source: string; upstreamModelId: string }>
  >
) {
  app.get('/api/v1/knowledge-subscription/tts-models', {
    errorHandler(error, request, reply) {
      if (!(error instanceof KnowledgeSubscriptionError)) throw error;
      return reply.code(error.statusCode).send({
        error: {
          code: 'knowledge_subscription_request',
          message: error.message,
          requestId: request.id
        }
      });
    }
  }, async (request) => {
    const actor = request.localActor;
    if (!actor?.ownerId) throw new KnowledgeSubscriptionError('请先登录。', 401);
    return { models: await ttsModels(actor) };
  });
}
