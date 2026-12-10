import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import type { SessionActorRef } from './admission.js';
import type { SessionService } from './service.js';

export interface SessionInputRouteContext {
  tenantId: string;
  actor: SessionActorRef;
  service: Pick<SessionService, 'createDraft' | 'submissionStatus' | 'control'>;
  /** Runs a control that sends new visible work under the host's Sessions application policy. */
  sending<T>(task: () => Promise<T>): Promise<T>;
}

/** A control refusal; a revision conflict names the revision the caller must adopt. */
export class SessionControlRefusal extends RouteError {
  constructor(
    status: number,
    code: string,
    message: string,
    readonly controlRevision?: number
  ) {
    super(status, code, message);
  }
}

const controlSchema = z.strictObject({
  controlToken: z.string().min(8).max(200),
  action: z.enum([
    'stop',
    'continue',
    'cancel_queued',
    'edit_queued',
    'steer_queued',
    'send_queued',
    'reorder_queued'
  ]),
  targetRunId: z.string().min(1).max(128).optional(),
  expectedControlRevision: z.number().int().nonnegative().optional(),
  inputId: z.string().min(1).max(128).optional(),
  text: z.string().trim().min(1).max(100_000).optional(),
  beforeInputId: z.string().min(1).max(128).nullable().optional(),
  scope: z.enum(['session', 'run']).optional()
});

// Stop and cancel_queued keep their original authority: revoking the Sessions
// application must not trap a running conversation.
const sendingActions = ['continue', 'edit_queued', 'steer_queued', 'send_queued', 'reorder_queued'];

export const createSessionDraftRoute: HostRoute<SessionInputRouteContext> = {
  method: 'POST',
  path: '/api/v1/session-drafts',
  operation: 'session.draft.create',
  handler: async (ctx) =>
    new RouteReply(201, await ctx.service.createDraft(ctx.tenantId, ctx.actor))
};

export const sessionSubmissionStatusRoute: HostRoute<SessionInputRouteContext> = {
  method: 'GET',
  path: '/api/v1/session-submissions/:token',
  operation: 'session.submission.status',
  async handler(ctx, { params }) {
    const result = await ctx.service.submissionStatus(
      ctx.tenantId,
      ctx.actor.id,
      String((params as { token?: unknown }).token)
    );
    if (result.status === 'not_found')
      throw new RouteError(404, 'submission_not_found', '该提交凭据不存在。');
    return result;
  }
};

export const sessionControlRoute: HostRoute<SessionInputRouteContext> = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/controls',
  operation: 'session.control',
  async handler(ctx, { params, body }) {
    const parsed = controlSchema.safeParse(body);
    if (!parsed.success) throw new RouteError(400, 'invalid_request', '控制请求不合法。');
    const input = parsed.data;
    const control = () =>
      ctx.service.control(
        { tenantId: ctx.tenantId },
        ctx.actor,
        String((params as { sessionId?: unknown }).sessionId),
        {
          controlToken: input.controlToken,
          action: input.action,
          expectedControlRevision: input.expectedControlRevision,
          inputId: input.inputId,
          ...(input.targetRunId ? { targetRunId: input.targetRunId } : {}),
          ...(input.action === 'edit_queued' ? { text: input.text } : {}),
          ...(input.action === 'reorder_queued'
            ? { beforeInputId: input.beforeInputId ?? null }
            : {}),
          scope: input.scope
        }
      );
    const result = await (sendingActions.includes(input.action) ? ctx.sending(control) : control());
    if (!result.ok)
      throw new SessionControlRefusal(
        result.status,
        result.code,
        result.message,
        result.controlRevision
      );
    return new RouteReply(202, result);
  }
};

export const sessionInputRoutes = [
  createSessionDraftRoute,
  sessionSubmissionStatusRoute,
  sessionControlRoute
];
