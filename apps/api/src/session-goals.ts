import { sessionGoalCalendarChoiceSchema } from '@keeco/contracts';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SessionAuthorityCeilingProvider } from './sessions.js';
import {
  SessionError,
  sessionGoalRoutes,
  type SessionGoalRouteContext,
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
  mountHostRoutes(app, sessionGoalRoutes, {
    context(request): SessionGoalRouteContext {
      const auth = actorOf(request);
      if (!auth) throw new RouteError(401, 'AUTHENTICATION_REQUIRED', '需要登录后使用会话。');
      return {
        ...auth,
        goals: options.goals,
        ...(options.calendarWatchAvailable ? { calendarWatchAvailable: true } : {}),
        ...(options.budgetReservations ? { budgetReservations: options.budgetReservations } : {}),
        kick: options.kick
      };
    },
    invalid: () => new RouteError(400, 'invalid_request', '请求不合法。'),
    failure(error) {
      throw error;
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
}
