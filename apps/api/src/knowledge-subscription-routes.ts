import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { LocalActor } from './app-core.js';
import {
  KnowledgeSubscriptionError,
  type KnowledgeSubscriptionPlans
} from '@keeco/plugins/knowledge-subscription/host/plans';
import type { KnowledgeSubscriptionHost } from '@keeco/plugins/knowledge-subscription/host/service';
import type { SessionStore } from '@keeco/session';

export function registerKnowledgePlanRoutes(
  app: FastifyInstance,
  plans: KnowledgeSubscriptionPlans,
  host: KnowledgeSubscriptionHost,
  sessions: SessionStore,
  workspaceId: string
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
  app.post('/api/v1/knowledge-subscription/sources/update', options, (request) =>
    plans.updateSource(owner(request.localActor), request.body)
  );
  app.post('/api/v1/knowledge-subscription/sources/remove', options, (request) =>
    plans.removeSource(owner(request.localActor), request.body)
  );
  app.post('/api/v1/knowledge-subscription/plans/remove', options, (request) => {
    const planId = (request.body as { planId?: unknown } | undefined)?.planId;
    if (typeof planId !== 'string')
      throw new KnowledgeSubscriptionError('请指明要删除的方案。', 400);
    return plans.removePlan(owner(request.localActor), planId);
  });
  app.get('/api/v1/knowledge-subscription/plans', options, (request) =>
    plans.list(owner(request.localActor))
  );
  app.get('/api/v1/knowledge-subscription/history', options, (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return plans.briefHistory(
      owner(request.localActor),
      sessions,
      workspaceId,
      request.query,
      request.signal
    );
  });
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
  app.get('/api/v1/knowledge-subscription/speech-voices', options, async (request) => {
    const actor = owner(request.localActor);
    const modelId = z.uuidv7().parse((request.query as { modelId?: unknown }).modelId);
    return plans.voiceReport(actor, modelId);
  });
  app.post('/api/v1/knowledge-subscription/speech-prefs', options, (request) =>
    plans.saveSpeechPrefs(owner(request.localActor), request.body)
  );
  app.post('/api/v1/knowledge-subscription/speech-verify', options, (request) =>
    plans.verifySpeechPrefs(owner(request.localActor), request.body, request.signal)
  );
  app.post('/api/v1/knowledge-subscription/speech-voices/remove', options, (request) =>
    plans.removeSpeechVoice(owner(request.localActor), request.body)
  );
  app.get('/api/v1/knowledge-subscription/speech-defaults', options, () => plans.speechDefaults());
  // Host facts are operator-scoped: only the authenticated local owner may read or write them.
  app.get('/api/v1/knowledge-subscription/host-settings', options, (request) => {
    owner(request.localActor);
    return host.hostSettingsView();
  });
  app.post('/api/v1/knowledge-subscription/host-settings', options, (request) => {
    owner(request.localActor);
    return host.applyHostSettings(request.body);
  });
  app.post('/api/v1/knowledge-subscription/host-settings/cdn', options, (request) => {
    owner(request.localActor);
    return host.changeCdnHost(request.body);
  });
}

/** Authorized TTS model list for the plugin page voice picker. */
export function registerKnowledgeTtsModelsRoute(
  app: FastifyInstance,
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
      const actor = request.localActor;
      if (!actor?.ownerId) throw new KnowledgeSubscriptionError('请先登录。', 401);
      return { models: await ttsModels(actor) };
    }
  );
}
