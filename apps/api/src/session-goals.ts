import { z } from 'zod';
import {
  sessionGoalCalendarWatchSchema,
  sessionGoalCalendarChoiceSchema,
  sessionGoalExecutionSchema,
  sessionGoalSourceSchema
} from '@keeco/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SessionAuthorityCeilingProvider } from './sessions.js';
import {
  SessionError,
  type SessionGoalContinuation,
  type SessionAdmissionStore
} from '@keeco/plugins/sessions';

export function registerSessionGoalRoutes(
  app: FastifyInstance,
  options: {
    goals: SessionGoalContinuation;
    calendarWatchAvailable?: boolean;
    admission: SessionAdmissionStore;
    resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
    authorityCeiling?: SessionAuthorityCeilingProvider;
    workspaceId: string;
    budgetReservations?: import('@keeco/quota').BudgetReservationStore;
    kick: () => void;
  }
) {
  const create = z.strictObject({
    creationToken: z.string().min(16).max(200),
    draftId: z.string().uuid().optional(),
    objective: z.string().trim().min(1).max(20_000),
    execution: sessionGoalExecutionSchema.optional(),
    calendarWatch: sessionGoalCalendarWatchSchema.optional(),
    sourceInput: sessionGoalSourceSchema.optional(),
    nextWake: z.iso.datetime().optional(),
    // Without a quota the goal is natural: it starts now and ends when the objective is achieved.
    quota: z
      .strictObject({
        maxWakes: z.number().int().min(1).max(1000),
        maxTokens: z.number().int().min(1).max(1_000_000_000).optional(),
        maxElapsedMs: z.number().int().min(60_000).max(2_592_000_000).optional()
      })
      .optional(),
    continuationPolicy: z
      .strictObject({
        intervalMs: z.number().int().min(1000).max(86_400_000),
        maxWakes: z.number().int().min(1).max(1000).optional()
      })
      .optional()
  });
  const control = z.strictObject({
    expectedRevision: z.number().int().nonnegative(),
    status: z.enum(['active', 'paused', 'complete', 'stopped'])
  });
  const actorOf = (request: FastifyRequest) => {
    const principal = options.resolveActor(request);
    if (!principal) return null;
    const authority = options.authorityCeiling?.factsOf(request);
    if (authority && !authority.ok)
      throw Object.assign(new Error(authority.message), { statusCode: 403, code: authority.code });
    return principal
      ? {
          actor: {
            type: 'human' as const,
            id: principal.userId,
            authorityCeiling: authority?.ok
              ? authority.facts
              : { tenantId: principal.tenantId, workspaceId: options.workspaceId }
          },
          scope: { tenantId: principal.tenantId }
        }
      : null;
  };
  app.get('/api/v1/sessions/:sessionId/goals', async (request, reply) => {
    const auth = actorOf(request);
    if (!auth) return reply.code(401).send({ error: { code: 'AUTHENTICATION_REQUIRED' } });
    const { sessionId } = request.params as { sessionId: string };
    const goals = await options.goals.listForActor(auth.scope, auth.actor, sessionId);
    if (goals === null) return reply.code(404).send({ error: { code: 'session_not_found' } });
    return {
      ...(options.calendarWatchAvailable &&
      'localOwnerAuthentication' in auth.actor.authorityCeiling &&
      auth.actor.authorityCeiling.localOwnerAuthentication &&
      (await options.goals.canObserveCalendar(auth.scope, auth.actor, sessionId))
        ? { calendarWatchAvailable: true }
        : {}),
      goals: await Promise.all(
        goals.map(async (goal) => {
          const limit = goal.quota?.maxTokens;
          if (limit === undefined) return goal;
          try {
            if (!options.budgetReservations?.usage) throw new Error('budget_usage_unavailable');
            const { charged, reserved } = await options.budgetReservations.usage(
              auth.scope.tenantId,
              `goal:${goal.id}:tokens`
            );
            return {
              ...goal,
              tokenUsage: {
                status: 'available',
                charged,
                reserved,
                remaining: Math.max(0, limit - charged - reserved)
              }
            };
          } catch {
            // A missing ledger/read failure is not a zero-consumption receipt.
            return { ...goal, tokenUsage: { status: 'unavailable' } };
          }
        })
      )
    };
  });
  app.post('/api/v1/sessions/:sessionId/goals', async (request, reply) => {
    const auth = actorOf(request);
    if (!auth) return reply.code(401).send({ error: { code: 'AUTHENTICATION_REQUIRED' } });
    const { sessionId } = request.params as { sessionId: string };
    const parsed = create.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '目标配置不合法。' } });
    const body = parsed.data;
    // The draft token was issued by this server to this principal. It names
    // one creation, including retries after a lost acknowledgement.
    const visible = await options.goals.listForActor(auth.scope, auth.actor, sessionId);
    // Credential validation and consumption occur inside the goal transaction.
    // A route-level live check races a concurrent committed retry.
    try {
      const goalId = await options.goals.creationId(
        auth.scope,
        auth.actor,
        sessionId,
        body.creationToken
      );
      if (body.draftId && body.draftId !== goalId)
        throw new SessionError('goal_revision_conflict', '目标身份与服务器创建凭据不一致。');
      const existing = visible?.find((goal) => goal.id === goalId);
      const now = new Date();
      const goal = await options.goals.createGoal(auth.scope, sessionId, {
        goalId,
        creationToken: body.creationToken,
        actor: auth.actor,
        objective: body.objective,
        ...(body.calendarWatch ? { calendarWatch: body.calendarWatch } : {}),
        ...(body.execution === undefined ? {} : { execution: body.execution }),
        ...(body.sourceInput === undefined ? {} : { sourceInput: body.sourceInput }),
        stopEpoch: 0,
        nextWake: body.nextWake ? new Date(body.nextWake) : body.quota === undefined ? now : null,
        ...(body.quota === undefined
          ? { quota: null }
          : {
              quota: {
                maxWakes: body.quota.maxWakes,
                ...(body.quota.maxTokens === undefined ? {} : { maxTokens: body.quota.maxTokens }),
                ...(body.quota.maxElapsedMs === undefined
                  ? {}
                  : { maxElapsedMs: body.quota.maxElapsedMs })
              }
            }),
        now,
        // exactOptionalPropertyTypes honesty: only DEFINED selections join the
        // durable record — an absent maxWakes stays absent, never explicit
        // undefined (same discipline as executionOptions in SessionService).
        ...(body.continuationPolicy === undefined
          ? { continuationPolicy: null }
          : {
              continuationPolicy: {
                intervalMs: body.continuationPolicy.intervalMs,
                ...(body.continuationPolicy.maxWakes === undefined
                  ? {}
                  : { maxWakes: body.continuationPolicy.maxWakes })
              }
            })
      });
      options.kick();
      return reply.code(existing ? 200 : 201).send({ goal });
    } catch (error) {
      if (!(error instanceof SessionError)) throw error;
      return reply
        .code(
          error.code === 'goal_authorization_required'
            ? 403
            : error.code === 'draft_expired'
              ? 410
              : 409
        )
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    }
  });
  app.post(
    '/api/v1/sessions/:sessionId/goals/:goalId/calendar-decision',
    async (request, reply) => {
      const auth = actorOf(request);
      if (!auth) return reply.code(401).send({ error: { code: 'AUTHENTICATION_REQUIRED' } });
      const parsed = sessionGoalCalendarChoiceSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
      const { sessionId, goalId } = request.params as { sessionId: string; goalId: string };
      try {
        const goal = await options.goals.chooseCalendarTime(
          auth.scope,
          auth.actor,
          sessionId,
          goalId,
          parsed.data
        );
        options.kick();
        return { goal };
      } catch (error) {
        if (!(error instanceof SessionError)) throw error;
        return reply
          .code(error.code === 'goal_authorization_required' ? 403 : 409)
          .send({ error: { code: error.code, message: error.message } });
      }
    }
  );
  app.post('/api/v1/sessions/:sessionId/goals/:goalId/control', async (request, reply) => {
    const auth = actorOf(request);
    if (!auth) return reply.code(401).send({ error: { code: 'AUTHENTICATION_REQUIRED' } });
    const parsed = control.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
    const { sessionId, goalId } = request.params as { sessionId: string; goalId: string };
    try {
      const goal = await options.goals.controlGoal(
        auth.scope,
        auth.actor,
        sessionId,
        goalId,
        parsed.data
      );
      options.kick();
      return { goal };
    } catch (error) {
      if (!(error instanceof SessionError)) throw error;
      return reply
        .code(
          error.code === 'goal_not_found'
            ? 404
            : error.code === 'goal_authorization_required'
              ? 403
              : 409
        )
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    }
  });
}
