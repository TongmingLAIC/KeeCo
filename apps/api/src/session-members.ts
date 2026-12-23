import type { GenuiService } from '@keeco/genui';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SessionFork,
  SessionParticipants,
  type SessionActorRef,
  type SessionDelegation
} from '@keeco/session';

/**
 * 统一 Session 成员/分叉/问题 HTTP 面（US11; contract §6/§8）。
 *
 * The TARGET membership write path: invites, revokes and leaves go straight
 * to the session authority (0164 memberships + policy_revision + facts).
 * The collaboration-side member routes retire with their package; nothing
 * here mirrors into them. Fork crosses an explicit boundary with the
 * snapshot digest as the only content. Question answering is the durable
 * DC03 path — the service mints the follow-up input through the SAME
 * admission (deterministic token), so there is no second input channel.
 *
 * Routes stay thin (validate → map errors → call the service). Idempotency
 * is structural (duplicate invite replays the row; first answer binds) —
 * the client supplies no business ids.
 */

const inviteRequestSchema = z.strictObject({
  principalType: z.enum(['human', 'agent']),
  principalId: z.string().min(1).max(128),
  role: z.enum(['editor', 'reviewer', 'viewer']),
  historyGrant: z.boolean().optional(),
  historyFromInputSeq: z.number().int().nonnegative().optional(),
  reason: z.string().max(500).optional()
});

const forkRequestSchema = z.strictObject({
  creationToken: z.string().min(16).max(200),
  title: z.string().trim().min(1).max(200).optional(),
  throughSeq: z.number().int().nonnegative().optional(),
  contextRef: z.string().min(1).max(300).optional(),
  fromTurn: z
    .strictObject({
      inputSeq: z.number().int().positive(),
      placement: z.enum(['after', 'before'])
    })
    .optional()
});

const branchAdoptRequestSchema = z.strictObject({
  forkSessionId: z.string().min(1).max(200),
  note: z.string().max(500).optional()
});

const answerRequestSchema = z.strictObject({
  answer: z.unknown(),
  followUp: z.boolean().optional()
});

export interface SessionMemberRouteOptions {
  genui: GenuiService;
  participants: SessionParticipants;
  fork: SessionFork;
  delegation: SessionDelegation;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  workspaceId: string;
}

export function registerSessionMemberRoutes(
  app: FastifyInstance,
  options: SessionMemberRouteOptions
): void {
  const { participants, fork, delegation } = options;

  const { requireActor, sendError, tenantOf } = sessionRouteContext(options);

  // ---- Membership: the one authority (target write path) ---------------------------

  app.get('/api/v1/sessions/:sessionId/members', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const memberships = await participants.list({ tenantId: tenantOf(actor) }, actor, sessionId);
    if (memberships === null) {
      // No membership or no session — the same answer, no existence oracle.
      return sendError(request, reply, {
        status: 404,
        code: 'session_not_found',
        message: '会话不存在。'
      });
    }
    return reply.send({
      members: memberships.map((m) => ({
        principalType: m.principalType,
        principalId: m.principalId,
        role: m.role,
        status: m.status,
        historyGrant: m.historyGrant,
        historyFromInputSeq: m.historyFromInputSeq,
        memberSince: m.createdAt,
        updatedAt: m.updatedAt
      }))
    });
  });

  app.post('/api/v1/sessions/:sessionId/members', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const parsed = inviteRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '邀请内容不合法。'
      });
    }
    const result = await participants.invite({ tenantId: tenantOf(actor) }, actor, sessionId, {
      principalType: parsed.data.principalType,
      principalId: parsed.data.principalId,
      role: parsed.data.role,
      ...(parsed.data.historyGrant !== undefined ? { historyGrant: parsed.data.historyGrant } : {}),
      ...(parsed.data.historyFromInputSeq !== undefined
        ? { historyFromInputSeq: parsed.data.historyFromInputSeq }
        : {}),
      ...(parsed.data.reason !== undefined ? { reason: parsed.data.reason } : {})
    });
    if (result.outcome === 'refused') {
      const status =
        result.code === 'session_not_found' ? 404 : result.code === 'permission_denied' ? 403 : 400;
      return sendError(request, reply, { status, code: result.code, message: result.message });
    }
    return reply.code(result.outcome === 'invited' ? 201 : 200).send({
      outcome: result.outcome,
      member: {
        principalType: result.membership.principalType,
        principalId: result.membership.principalId,
        role: result.membership.role,
        status: result.membership.status,
        historyGrant: result.membership.historyGrant,
        historyFromInputSeq: result.membership.historyFromInputSeq
      },
      policyRevision: result.policyRevision
    });
  });

  app.delete(
    '/api/v1/sessions/:sessionId/members/:principalType/:principalId',
    async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId, principalType, principalId } = request.params as {
        sessionId: string;
        principalType: string;
        principalId: string;
      };
      if (principalType !== 'human' && principalType !== 'agent') {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '主体类型不合法。'
        });
      }
      const result = await participants.revoke({ tenantId: tenantOf(actor) }, actor, sessionId, {
        principalType,
        principalId
      });
      if (result.outcome === 'refused') {
        const status = result.code === 'session_not_found' ? 404 : 403;
        return sendError(request, reply, { status, code: result.code, message: result.message });
      }
      if (result.outcome === 'last_owner') {
        return sendError(request, reply, {
          status: 409,
          code: 'last_owner',
          message: result.message
        });
      }
      if (result.outcome === 'member_not_found') {
        return sendError(request, reply, {
          status: 404,
          code: 'member_not_found',
          message: '该成员不存在。'
        });
      }
      return reply.send({ outcome: 'removed', policyRevision: result.policyRevision });
    }
  );

  app.post('/api/v1/sessions/:sessionId/members/leave', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const result = await participants.leave({ tenantId: tenantOf(actor) }, actor, sessionId);
    if (result.outcome === 'last_owner') {
      return sendError(request, reply, {
        status: 409,
        code: 'last_owner',
        message: result.message
      });
    }
    if (result.outcome === 'member_not_found') {
      return sendError(request, reply, {
        status: 404,
        code: 'member_not_found',
        message: '你不是该会话成员。'
      });
    }
    if (result.outcome === 'refused') {
      const status = result.code === 'session_not_found' ? 404 : 403;
      return sendError(request, reply, { status, code: result.code, message: result.message });
    }
    return reply.send({ outcome: 'left', policyRevision: result.policyRevision });
  });

  // ---- Fork: explicit boundary, minimal context ----------------------------

  app.get('/api/v1/sessions/:sessionId/context-snapshots', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const snapshots = await fork.snapshots({ tenantId: tenantOf(actor) }, actor, sessionId);
    return snapshots
      ? reply.send({ snapshots })
      : sendError(request, reply, {
          status: 404,
          code: 'session_not_found',
          message: '会话不存在。'
        });
  });

  app.post('/api/v1/sessions/:sessionId/fork', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const parsed = forkRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '分叉参数不合法。'
      });
    }
    const result = await fork.fork({ tenantId: tenantOf(actor) }, actor, sessionId, {
      creationToken: parsed.data.creationToken,
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      ...(parsed.data.throughSeq !== undefined ? { throughSeq: parsed.data.throughSeq } : {}),
      ...(parsed.data.contextRef !== undefined ? { contextRef: parsed.data.contextRef } : {}),
      ...(parsed.data.fromTurn !== undefined ? { fromTurn: parsed.data.fromTurn } : {})
    });
    if (result.outcome === 'refused') {
      const status =
        result.code === 'session_not_found' ? 404 : result.code === 'permission_denied' ? 403 : 400;
      return sendError(request, reply, { status, code: result.code, message: result.message });
    }
    return reply.code(result.outcome === 'forked' ? 201 : 200).send({
      outcome: result.outcome,
      forkSessionId: result.fork.id,
      throughSeq: result.boundary.throughSeq,
      cause: 'user'
    });
  });

  // Branch lineage: what the adoption surface offers. Lineage only —
  // a branch's own history stays a membership question in that branch.
  app.get('/api/v1/sessions/:sessionId/branches', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const branches = await fork.branches({ tenantId: tenantOf(actor) }, actor, sessionId);
    return branches
      ? reply.send({
          branches: branches.map((branch) => ({
            sessionId: branch.sessionId,
            title: branch.title,
            lifecycle: branch.lifecycle,
            throughSeq: branch.throughSeq,
            updatedAt: branch.updatedAt
          }))
        })
      : sendError(request, reply, {
          status: 404,
          code: 'session_not_found',
          message: '会话不存在。'
        });
  });

  // Branch adoption: one durable source-session fact per branch; a
  // repeated request converges on the same row (idempotent by event id).
  app.post('/api/v1/sessions/:sessionId/branch-adoption', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return;
    const { sessionId } = request.params as { sessionId: string };
    const parsed = branchAdoptRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '分支采纳参数不合法。'
      });
    }
    const result = await fork.adopt({ tenantId: tenantOf(actor) }, actor, sessionId, {
      forkSessionId: parsed.data.forkSessionId,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {})
    });
    if (result.outcome === 'refused') {
      const status =
        result.code === 'session_not_found' || result.code === 'fork_not_found'
          ? 404
          : result.code === 'permission_denied'
            ? 403
            : 400;
      return sendError(request, reply, { status, code: result.code, message: result.message });
    }
    return reply.code(200).send({ outcome: 'adopted', forkSessionId: result.forkSessionId });
  });

  // ---- Durable questions: visible history, answering mints the input --------

  app.get('/api/v1/sessions/:sessionId/questions', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as { status?: string };
    const raw = query.status;
    const filter: { status?: 'asked' | 'answered' } =
      raw === 'asked' || raw === 'answered' ? { status: raw } : {};
    const questions = await delegation.listQuestions(
      { tenantId: tenantOf(actor) },
      actor,
      sessionId,
      filter
    );
    if (questions === null) {
      return sendError(request, reply, {
        status: 404,
        code: 'session_not_found',
        message: '会话不存在。'
      });
    }
    return reply.send({
      questions: questions.map((q) => ({
        questionId: q.questionId,
        question: q.question,
        options: q.options,
        blocking: q.blocking,
        askedByRun: q.askedByRun,
        waitingDelegationIds: q.waitingDelegationIds,
        status: q.status,
        answer: q.answer,
        answeredBy:
          q.answeredById === null ? null : `${q.answeredByType ?? 'unknown'}:${q.answeredById}`,
        askedAt: q.createdAt,
        answeredAt: q.answeredAt,
        followUpInputId: q.followUpInputId
      }))
    });
  });

  app.post(
    '/api/v1/sessions/:sessionId/questions/:questionId/abandon-follow-up',
    async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId, questionId } = request.params as { sessionId: string; questionId: string };
      const abandoned = await delegation.abandonFollowUp(
        { tenantId: tenantOf(actor) },
        actor,
        sessionId,
        questionId
      );
      return reply.code(abandoned ? 200 : 409).send({ abandoned });
    }
  );

  app.post(
    '/api/v1/sessions/:sessionId/delegations/:delegationId/abandon',
    async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId, delegationId } = request.params as {
        sessionId: string;
        delegationId: string;
      };
      const scope = { tenantId: tenantOf(actor) };
      const abandoned = await delegation.abandonDelegation(scope, actor, sessionId, delegationId);
      // The response carries the SETTLED row: a remote pending abandonment
      // records `remote_outcome_unknown`, and the operator must be able to
      // read that terminal fact (and its residual-risk wording) without a
      // second request. A refusal (409) resolves to null.
      const settled = abandoned
        ? await delegation.getDelegation(scope, sessionId, delegationId)
        : null;
      return reply.code(abandoned ? 200 : 409).send({ abandoned, delegation: settled });
    }
  );

  registerSessionQuestionRoutes(app, options);
}

type SessionQuestionRouteOptions = Pick<
  SessionMemberRouteOptions,
  'genui' | 'resolveActor' | 'workspaceId'
>;

function sessionRouteContext({
  resolveActor,
  workspaceId
}: Pick<SessionMemberRouteOptions, 'resolveActor' | 'workspaceId'>) {
  const actorOf = (request: FastifyRequest): SessionActorRef | null => {
    const principal = resolveActor(request);
    if (!principal) return null;
    return {
      type: 'human',
      id: principal.userId,
      authorityCeiling: { tenantId: principal.tenantId, workspaceId }
    };
  };

  const sendError = (
    request: FastifyRequest,
    reply: FastifyReply,
    failure: { status: number; code: string; message: string }
  ) => {
    reply.code(failure.status).send({
      error: { code: failure.code, message: failure.message, requestId: request.id }
    });
  };

  const requireActor = (
    request: FastifyRequest,
    reply: FastifyReply
  ): SessionActorRef | { status: number; code: string; message: string } => {
    const actor = actorOf(request);
    if (!actor) {
      reply.code(401).send({
        error: {
          code: 'AUTHENTICATION_REQUIRED',
          message: '需要登录后使用会话。',
          requestId: request.id
        }
      });
      return { status: 401, code: 'AUTHENTICATION_REQUIRED', message: 'authentication required' };
    }
    return actor;
  };

  const tenantOf = (actor: SessionActorRef): string =>
    (actor.authorityCeiling as { tenantId?: string }).tenantId ?? '';

  return { requireActor, sendError, tenantOf };
}

/** Reuse the original question owner for finite peer transports. */
export function registerSessionQuestionRoutes(
  app: FastifyInstance,
  options: SessionQuestionRouteOptions
): void {
  const { workspaceId } = options;
  const { requireActor, sendError, tenantOf } = sessionRouteContext(options);
  for (const url of [
    '/api/v1/genui/sessions/:sessionId/questions/:questionId/answers',
    '/api/v1/sessions/:sessionId/questions/:questionId/answers'
  ])
    app.post(url, async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId, questionId } = request.params as {
        sessionId: string;
        questionId: string;
      };
      const parsed = answerRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '回答内容不合法。'
        });
      }
      const result = await options.genui.interactions.answer(
        { tenantId: tenantOf(actor), workspaceId },
        actor,
        sessionId,
        questionId,
        {
          answer: parsed.data.answer,
          ...(parsed.data.followUp !== undefined ? { followUp: parsed.data.followUp } : {})
        }
      );
      if (result.outcome === 'answered' || result.outcome === 'replay') {
        return reply.send({
          outcome: result.outcome,
          questionId: result.question.questionId,
          // A fresh answer reports the minted input; a replay reports the
          // durable one already recorded on the question.
          followUpInputId:
            result.outcome === 'answered' ? result.followUpInputId : result.question.followUpInputId
        });
      }
      const status =
        result.outcome === 'not_found'
          ? 404
          : result.outcome === 'permission_denied'
            ? 403
            : result.outcome === 'answer_conflict'
              ? 409
              : 400;
      return sendError(request, reply, {
        status,
        code: result.outcome,
        message: result.message
      });
    });
  for (const url of [
    '/api/v1/genui/sessions/:sessionId/questions/answers',
    '/api/v1/sessions/:sessionId/questions/answers'
  ])
    app.post(url, async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId } = request.params as {
        sessionId: string;
      };
      const parsed = z
        .strictObject({
          answers: z
            .array(
              z.strictObject({
                questionId: z.string().min(1).max(300),
                answer: z.string().trim().min(1).max(20000)
              })
            )
            .min(1)
            .max(50)
        })
        .safeParse(request.body ?? {});
      if (!parsed.success) {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '回答内容不合法。'
        });
      }
      const result = await options.genui.interactions.answerBatch(
        { tenantId: tenantOf(actor), workspaceId },
        actor,
        sessionId,
        parsed.data.answers
      );
      if (result.outcome === 'answered' || result.outcome === 'replay') {
        return reply.send({
          outcome: result.outcome,
          questionId: result.question.questionId,
          // A fresh answer reports the minted input; a replay reports the
          // durable one already recorded on the question.
          followUpInputId:
            result.outcome === 'answered' ? result.followUpInputId : result.question.followUpInputId
        });
      }
      const status =
        result.outcome === 'not_found'
          ? 404
          : result.outcome === 'permission_denied'
            ? 403
            : result.outcome === 'answer_conflict'
              ? 409
              : 400;
      return sendError(request, reply, {
        status,
        code: result.outcome,
        message: result.message
      });
    });
}
