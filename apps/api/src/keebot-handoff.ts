import {
  SessionError,
  effectiveRole,
  roleAllows,
  type SessionService,
  type SessionStore
} from '@keeco/session';
import { primaryResidentKey } from './bundled-resident-agents.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ResidentAgentOwner } from './resident-agent-store.js';
import type { ResidentAgents } from './resident-agents.js';

export interface KeeBotHandoffOptions {
  service: SessionService;
  store: Pick<SessionStore, 'listMemberships' | 'appendEvents'>;
  agents: ResidentAgents;
  workspaceId: string;
  ownerForRequest: (request: FastifyRequest) => ResidentAgentOwner | null;
}

const handoffSchema = z.strictObject({
  /** The session the message comes from; the notice lands here. */
  sessionId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(100_000),
  /** Server-issued idempotency credential (from POST /api/v1/session-drafts);
   *  a replay answers with the stored receipt. */
  submissionToken: z.string().min(16).max(200).optional()
});

/**
 * POST /api/v1/keebot/handoff — move a message from an ordinary session to the
 * requester's KeeBot home session (@KeeBot 转交). One call: resolve the KeeBot
 * binding, submit the text into the home session as the requesting human (so
 * the resident default agent binds exactly like a direct send), then leave a
 * notice in the source session's timeline. The notice never rolls the submit
 * back; the receipt is the source of truth for the caller.
 */
export function registerKeeBotHandoffRoute(app: FastifyInstance, options: KeeBotHandoffOptions) {
  const sendError = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    code: string,
    message: string
  ) => reply.code(status).send({ error: { code, message, requestId: request.id } });

  app.post('/api/v1/keebot/handoff', async (request, reply) => {
    const owner = options.ownerForRequest(request);
    if (!owner)
      return sendError(request, reply, 401, 'authentication_required', '需要登录后使用。');
    const parsed = handoffSchema.safeParse(request.body);
    if (!parsed.success)
      return sendError(request, reply, 400, 'invalid_request', '转交内容不合法。');
    const { sessionId, text } = parsed.data;
    // Same send authority the ordinary submit path enforces for the source
    // session, checked before any binding side effect.
    const members = await options.store.listMemberships({ tenantId: owner.tenantId }, sessionId);
    const role = effectiveRole(members, 'human', owner.userId);
    if (!role || !roleAllows(role, 'input.submit'))
      return sendError(request, reply, 403, 'permission_denied', '无权向该会话发送内容。');
    try {
      if (!primaryResidentKey)
        return sendError(request, reply, 404, 'keebot_not_found', 'KeeBot 不存在。');
      const resident = await options.agents.ensure(owner, primaryResidentKey);
      if (!resident) return sendError(request, reply, 404, 'keebot_not_found', 'KeeBot 不存在。');
      if (resident.status !== 'active')
        return sendError(
          request,
          reply,
          409,
          'keebot_paused',
          'KeeBot 已暂停，恢复后才能接手会话消息。'
        );
      const actor = { type: 'human' as const, id: owner.userId };
      const token =
        parsed.data.submissionToken ??
        (await options.service.createDraft(owner.tenantId, actor)).submissionToken;
      const result = await options.service.submit(
        { tenantId: owner.tenantId, workspaceId: options.workspaceId },
        actor,
        {
          sessionId: resident.homeSessionId,
          kind: 'advance',
          text,
          submissionToken: token,
          handoffOrigin: { sourceSessionId: sessionId }
        }
      );
      if (!result.ok) return sendError(request, reply, result.status, result.code, result.message);
      const eventId = `keebot-handoff:${result.inputId}:notified`;
      try {
        await options.store.appendEvents({ tenantId: owner.tenantId }, sessionId, [
          {
            eventId,
            type: 'keebot.handoff',
            source: { kind: 'session', id: resident.homeSessionId, eventId },
            actor,
            itemId: `keebot-handoff:${result.inputId}`,
            payload: {
              homeSessionId: resident.homeSessionId,
              inputId: result.inputId,
              disposition: result.disposition,
              excerpt: text.slice(0, 2000)
            },
            occurredAt: new Date()
          }
        ]);
      } catch (error) {
        request.log.warn(
          { err: error, sessionId, inputId: result.inputId },
          'keebot_handoff.notice_failed'
        );
      }
      return reply.code(result.disposition === 'scheduled' ? 202 : 200).send({
        status: 'accepted',
        homeSessionId: resident.homeSessionId,
        inputId: result.inputId,
        inputSeq: result.inputSeq,
        disposition: result.disposition,
        replayed: result.replayed
      });
    } catch (error) {
      if (error instanceof SessionError && error.code === 'permission_denied')
        return sendError(request, reply, 403, error.code, error.message);
      request.log.error({ err: error }, 'KeeBot handoff unavailable');
      return sendError(request, reply, 503, 'keebot_unavailable', 'KeeBot 暂时不可用，请重试。');
    }
  });
}
