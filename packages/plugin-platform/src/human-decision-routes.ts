import type {
  AutomaticDecisionView,
  HumanDecisionPreferences,
  HumanDecisionView
} from '@keeco/contracts';
import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import type { HumanDecisionActor } from './human-decisions.js';

export interface HumanDecisionRouteContext {
  /** The authenticated caller; identity never comes from the request body. */
  actor(): Promise<HumanDecisionActor | null>;
  readonly decisions: {
    list(sessionId: string, actor: HumanDecisionActor): Promise<HumanDecisionView[]>;
    automaticHistory(
      sessionId: string,
      actor: HumanDecisionActor
    ): Promise<AutomaticDecisionView[]>;
    preferences(sessionId: string): Promise<HumanDecisionPreferences>;
    answer(
      sessionId: string,
      decisionId: string,
      actor: HumanDecisionActor,
      input: { digest: string; choice: string }
    ): Promise<{ runId: string; duplicate: boolean }>;
  };
  /** Wakes the run whose durable answer was just stored. */
  answered(runId: string, sessionId: string, actor: HumanDecisionActor): void | Promise<void>;
}

function refusal(error: unknown): RouteError {
  if (error instanceof RouteError) return error;
  const code =
    error instanceof Error && error.message.startsWith('decision_')
      ? error.message
      : 'decision_unavailable';
  return new RouteError(
    code === 'decision_authentication_required'
      ? 401
      : code === 'decision_not_found' || code === 'decision_owner_unavailable'
        ? 404
        : code === 'decision_unavailable'
          ? 503
          : 409,
    code,
    code === 'decision_input_changed'
      ? '任务输入已更新，这项决策已失效。请查看当前任务。'
      : '这项决策的状态或权限已变化，请刷新后重试。'
  );
}

async function actor(ctx: HumanDecisionRouteContext) {
  const value = await ctx.actor();
  if (!value) throw new Error('decision_authentication_required');
  return value;
}

type Route = HostRoute<HumanDecisionRouteContext>;
const answerBody = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  choice: z.string().min(1).max(32)
});

export const listHumanDecisionsRoute = {
  method: 'GET',
  path: '/api/v1/sessions/:sessionId/human-decisions',
  operation: 'decision.list' as const,
  async handler(ctx, { params }) {
    try {
      const { sessionId } = params as { sessionId: string };
      const identity = await actor(ctx);
      const items = await ctx.decisions.list(sessionId, identity);
      return {
        items,
        automatic: await ctx.decisions.automaticHistory(sessionId, identity),
        preferences: await ctx.decisions.preferences(sessionId)
      };
    } catch (error) {
      throw refusal(error);
    }
  }
} satisfies Route;

export const answerHumanDecisionRoute = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/human-decisions/:decisionId/answer',
  operation: 'decision.answer' as const,
  async handler(ctx, { params, body }) {
    const parsed = answerBody.safeParse(body);
    if (!parsed.success)
      throw new RouteError(400, 'decision_invalid_request', '请选择当前决策提供的选项。');
    try {
      const { sessionId, decisionId } = params as { sessionId: string; decisionId: string };
      const identity = await actor(ctx);
      const result = await ctx.decisions.answer(sessionId, decisionId, identity, parsed.data);
      // The durable answer is the outbox; a failed or repeated wake is replayable.
      await ctx.answered(result.runId, sessionId, identity);
      return { accepted: true, duplicate: result.duplicate };
    } catch (error) {
      throw refusal(error);
    }
  }
} satisfies Route;

export const humanDecisionRoutes = [listHumanDecisionsRoute, answerHumanDecisionRoute];
