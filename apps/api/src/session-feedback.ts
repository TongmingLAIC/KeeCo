import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ReplyFeedbackStore } from './feedback-store.js';
import { replyFeedbackSchema } from '@keeco/contracts';
import {
  contentSourceInputSeq,
  contentVisible,
  readingPositionOf,
  type SessionProjectionStore,
  type SessionStore
} from '@keeco/plugins/sessions';

export { REPLY_FEEDBACK_SOURCE } from './feedback-store.js';

export function registerSessionFeedbackRoutes(
  app: FastifyInstance,
  options: {
    feedback: ReplyFeedbackStore;
    store: SessionStore & SessionProjectionStore;
    resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  }
) {
  const { feedback } = options;
  const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = options.resolveActor(request);
    if (!actor) {
      reply.code(401).send({ error: { code: 'AUTHENTICATION_REQUIRED', message: '请先登录。' } });
      return null;
    }
    const { sessionId, itemId } = request.params as { sessionId: string; itemId: string };
    const scope = { tenantId: actor.tenantId };
    const session = await options.store.getSession(scope, sessionId);
    const position =
      session && session.lifecycle !== 'tombstoned'
        ? readingPositionOf(
            session,
            await options.store.listMemberships(scope, sessionId),
            'human',
            actor.userId
          )
        : null;
    const item = position
      ? (await options.store.listItems(scope, sessionId, { itemIds: [itemId], limit: 1 }))[0]
      : undefined;
    if (
      !position ||
      !item ||
      item.kind !== 'agent_message' ||
      !contentVisible(position, item.audience, contentSourceInputSeq(item.payload))
    ) {
      reply
        .code(404)
        .send({ error: { code: 'reply_not_found', message: '回复不存在或无权访问。' } });
      return null;
    }
    return { ...actor, sessionId, itemId };
  };
  const path = '/api/v1/sessions/:sessionId/items/:itemId/feedback';
  app.get(path, async (request, reply) => {
    const value = await authorize(request, reply);
    if (!value) return reply;
    return { feedback: await feedback.read(value) };
  });
  app.post(path, async (request, reply) => {
    const value = await authorize(request, reply);
    if (!value) return reply;
    const parsed = replyFeedbackSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: '请选择反馈原因或填写详情（最多 4000 字）。'
        }
      });
    return { feedback: await feedback.save(value, parsed.data) };
  });
}
