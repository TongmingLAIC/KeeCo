import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { LocalActor } from '../../../composition/local-authority-contracts.js';
import type {
  PersonalProducerRoutes,
  PersonalProducerSessionRoutes
} from '../../../composition/slots/personal.producer.js';
import { KnowledgeSubscriptionError, type KnowledgeSubscriptionPlans } from './plans.js';
import type { KnowledgeSubscriptionHost } from './service.js';

export function registerKnowledgePlanRoutes(
  { app, actor: actorFor }: PersonalProducerRoutes,
  plans: KnowledgeSubscriptionPlans,
  host: KnowledgeSubscriptionHost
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
    plans.preview(owner(actorFor(request)), request.body, request.signal)
  );
  app.post('/api/v1/knowledge-subscription/sources', options, (request) =>
    plans.addSource(owner(actorFor(request)), request.body)
  );
  app.post('/api/v1/knowledge-subscription/sources/update', options, (request) =>
    plans.updateSource(owner(actorFor(request)), request.body)
  );
  app.post('/api/v1/knowledge-subscription/sources/remove', options, (request) =>
    plans.removeSource(owner(actorFor(request)), request.body)
  );
  app.post('/api/v1/knowledge-subscription/plans/remove', options, (request) => {
    const planId = (request.body as { planId?: unknown } | undefined)?.planId;
    if (typeof planId !== 'string')
      throw new KnowledgeSubscriptionError('请指明要删除的方案。', 400);
    return plans.removePlan(owner(actorFor(request)), planId);
  });
  app.get('/api/v1/knowledge-subscription/plans', options, (request) =>
    plans.list(owner(actorFor(request)))
  );
  app.post('/api/v1/knowledge-subscription/plans', options, (request) =>
    plans.save(owner(actorFor(request)), request.body)
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/knowledge-subscription/plans/:id/update',
    options,
    (request) => plans.save(owner(actorFor(request)), request.body, request.params.id)
  );
  app.get('/api/v1/knowledge-subscription/speech-prefs', options, (request) =>
    plans.speechPrefs(owner(actorFor(request)))
  );
  app.get('/api/v1/knowledge-subscription/speech-voices', options, async (request) => {
    const actor = owner(actorFor(request));
    const modelId = z.uuidv7().parse((request.query as { modelId?: unknown }).modelId);
    return plans.voiceReport(actor, modelId);
  });
  app.post('/api/v1/knowledge-subscription/speech-prefs', options, (request) =>
    plans.saveSpeechPrefs(owner(actorFor(request)), request.body)
  );
  app.post('/api/v1/knowledge-subscription/speech-verify', options, (request) =>
    plans.verifySpeechPrefs(owner(actorFor(request)), request.body, request.signal)
  );
  app.post('/api/v1/knowledge-subscription/speech-voices/remove', options, (request) =>
    plans.removeSpeechVoice(owner(actorFor(request)), request.body)
  );
  app.get('/api/v1/knowledge-subscription/speech-defaults', options, () => plans.speechDefaults());
  // Host facts are operator-scoped: only the authenticated local owner may read or write them.
  app.get('/api/v1/knowledge-subscription/host-settings', options, (request) => {
    owner(actorFor(request));
    return host.hostSettingsView();
  });
  app.post('/api/v1/knowledge-subscription/host-settings', options, (request) => {
    owner(actorFor(request));
    return host.applyHostSettings(request.body);
  });
  app.post('/api/v1/knowledge-subscription/host-settings/cdn', options, (request) => {
    owner(actorFor(request));
    return host.changeCdnHost(request.body);
  });
}

/** Authorized TTS model list for the plugin page voice picker. */
export function registerKnowledgeTtsModelsRoute(
  { app, actor: actorFor }: PersonalProducerRoutes,
  ttsModels: (
    actor: LocalActor
  ) => Promise<Array<{ modelId: string; name: string; source: string; upstreamModelId: string }>>
) {
  app.get(
    '/api/v1/knowledge-subscription/tts-models',
    {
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
    },
    async (request) => {
      const actor = actorFor(request);
      if (!actor?.ownerId) throw new KnowledgeSubscriptionError('请先登录。', 401);
      return { models: await ttsModels(actor) };
    }
  );
}

/** The newest brief one plan has delivered. Needs the session store, so it rides the session routes. */
export function registerKnowledgePlanBriefRoute(
  { app, actor: actorFor, store, workspaceId }: PersonalProducerSessionRoutes,
  plans: KnowledgeSubscriptionPlans
) {
  app.get<{ Params: { id: string } }>(
    '/api/v1/knowledge-subscription/plans/:id/brief',
    {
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
    },
    async (request, reply) => {
      const actor = actorFor(request);
      if (!actor) throw new KnowledgeSubscriptionError('请先登录。', 401);
      reply.header('Cache-Control', 'private, no-store');
      return plans.planBrief(actor, store, workspaceId, request.params.id, request.signal);
    }
  );
}

/** Briefs delivered in the seven days ending at `day`, newest first. */
export function registerKnowledgeBriefHistoryRoute(
  { app, actor: actorFor, store, workspaceId }: PersonalProducerSessionRoutes,
  plans: KnowledgeSubscriptionPlans
) {
  app.get(
    '/api/v1/knowledge-subscription/history',
    {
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
    },
    async (request, reply) => {
      const actor = actorFor(request);
      if (!actor) throw new KnowledgeSubscriptionError('请先登录。', 401);
      reply.header('Cache-Control', 'private, no-store');
      return plans.briefHistory(actor, store, workspaceId, request.query, request.signal);
    }
  );
}
