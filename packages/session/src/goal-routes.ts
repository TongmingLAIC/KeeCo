import { sessionGoalCreateRequestSchema, sessionGoalControlRequestSchema } from '@keeco/contracts';
import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import type { SessionActorRef } from './admission.js';
import type { SessionGoalContinuation, SessionGoalRecord } from './goal-continuation.js';
import { SessionError } from './domain.js';

export interface SessionGoalRouteContext {
  scope: { tenantId: string };
  actor: SessionActorRef;
  goals: SessionGoalContinuation;
  calendarWatchAvailable?: boolean;
  budgetReservations?: {
    usage?(tenantId: string, bucket: string): Promise<{ charged: number; reserved: number }>;
  };
  now?(): Date;
  kick(): void;
}

function refusal(error: unknown): never {
  if (!(error instanceof SessionError)) throw error;
  const status =
    error.code === 'goal_authorization_required'
      ? 403
      : error.code === 'goal_not_found'
        ? 404
        : error.code === 'draft_expired'
          ? 410
          : 409;
  throw new RouteError(status, error.code, error.message);
}

// Host proofs and execution bindings stay inside the continuation service.
function view({ authorization, ...goal }: SessionGoalRecord) {
  return {
    ...goal,
    authorization: authorization
      ? {
          principalId: authorization.principalId,
          ...(authorization.calendarWatch ? { calendarWatch: authorization.calendarWatch } : {}),
          ...(authorization.calendarDecision
            ? { calendarDecision: authorization.calendarDecision }
            : {})
        }
      : null
  };
}

type Route = HostRoute<SessionGoalRouteContext>;

const list = {
  method: 'GET',
  path: '/api/v1/sessions/:sessionId/goals',
  operation: 'session.goals.list' as const,
  async handler(ctx, { params }) {
    const { sessionId } = params as { sessionId: string };
    const goals = await ctx.goals.listForActor(ctx.scope, ctx.actor, sessionId);
    if (goals === null) throw new RouteError(404, 'session_not_found', '会话不存在。');
    const proof = (ctx.actor.authorityCeiling as { localOwnerAuthentication?: unknown } | undefined)
      ?.localOwnerAuthentication;
    return {
      ...(ctx.calendarWatchAvailable &&
      proof &&
      (await ctx.goals.canObserveCalendar(ctx.scope, ctx.actor, sessionId))
        ? { calendarWatchAvailable: true }
        : {}),
      goals: await Promise.all(
        goals.map(async (record) => {
          const goal = view(record);
          const limit = goal.quota?.maxTokens ?? record.authorization?.modelBudget?.maxModelTokens;
          if (limit === undefined) return goal;
          try {
            if (!ctx.budgetReservations?.usage) throw new Error('budget_usage_unavailable');
            const { charged, reserved } = await ctx.budgetReservations.usage(
              ctx.scope.tenantId,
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
            return { ...goal, tokenUsage: { status: 'unavailable' } };
          }
        })
      )
    };
  }
} satisfies Route;

const create = {
  method: 'POST',
  path: list.path,
  operation: 'session.goals.create' as const,
  async handler(ctx, input) {
    const { sessionId } = input.params as { sessionId: string };
    const parsed = sessionGoalCreateRequestSchema.safeParse(input.body);
    if (!parsed.success) throw new RouteError(400, 'invalid_request', '目标配置不合法。');
    const body = parsed.data;
    const visible = await ctx.goals.listForActor(ctx.scope, ctx.actor, sessionId);
    if (visible === null) throw new RouteError(404, 'session_not_found', '会话不存在。');
    // Credential validation and consumption occur inside the goal transaction.
    // A route-level live check races a concurrent committed retry.
    try {
      const goalId = await ctx.goals.creationId(
        ctx.scope,
        ctx.actor,
        sessionId,
        body.creationToken
      );
      if (body.draftId && body.draftId !== goalId)
        throw new SessionError('goal_revision_conflict', '目标身份与服务器创建凭据不一致。');
      const existing = visible.find((goal) => goal.id === goalId);
      const now = ctx.now?.() ?? new Date();
      const goal = await ctx.goals.createGoal(ctx.scope, sessionId, {
        goalId,
        creationToken: body.creationToken,
        actor: ctx.actor,
        objective: body.objective,
        ...(body.acceptance ? { acceptance: body.acceptance } : {}),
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
                ...(body.quota.modelSpend ? { modelSpend: body.quota.modelSpend } : {}),
                ...(body.quota.maxTokens === undefined ? {} : { maxTokens: body.quota.maxTokens }),
                ...(body.quota.maxElapsedMs === undefined
                  ? {}
                  : { maxElapsedMs: body.quota.maxElapsedMs })
              }
            }),
        now,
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
      ctx.kick();

      return new RouteReply(existing ? 200 : 201, { goal: view(goal) });
    } catch (error) {
      refusal(error);
    }
  }
} satisfies Route;

const control = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/goals/:goalId/control',
  operation: 'session.goals.control' as const,
  async handler(ctx, { params, body }) {
    const { sessionId, goalId } = params as { sessionId: string; goalId: string };
    const parsed = sessionGoalControlRequestSchema.safeParse(body);
    if (!parsed.success) throw new RouteError(400, 'invalid_request', '目标控制请求不合法。');
    try {
      const goal = await ctx.goals.controlGoal(
        ctx.scope,
        ctx.actor,
        sessionId,
        goalId,
        parsed.data
      );
      ctx.kick();
      return { goal: view(goal) };
    } catch (error) {
      refusal(error);
    }
  }
} satisfies Route;

export const sessionGoalRoutes = [list, create, control];
