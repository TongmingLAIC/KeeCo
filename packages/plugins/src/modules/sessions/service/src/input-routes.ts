import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import { z } from 'zod';
import {
  sessionRecoveryRequestSchema,
  type SessionSubmissionRequest
} from '@keeco/contracts/session-inputs';
import { SessionError, type SessionRecord } from './domain.js';
import type { SessionAdmissionStore, SessionActorRef } from './admission.js';
import type { SessionService, SubmitBody } from './service.js';

export function prepareSessionSubmission(body: SessionSubmissionRequest): SubmitBody | RouteError {
  const blocks = Array.isArray(body.content) ? body.content : [];
  if (blocks.some((block) => block.type === 'interaction_response'))
    return new RouteError(400, 'interaction_response_requires_owner', '请在对应问题中提交回答。');
  const structured = Array.isArray(body.content) ? undefined : body.content;
  const text =
    body.text ??
    structured?.text ??
    blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
  const annotations = structured?.annotations;
  if (!text.trim() && !(body.kind === 'steer' && annotations?.length))
    return new RouteError(400, 'invalid_request', '输入内容不能为空。');
  return {
    ...body,
    text,
    // A discussion review only admits plain text. Retain explicit structured input for refusal.
    content:
      body.discussionReference?.kind === 'review' && body.content === undefined
        ? undefined
        : {
            text,
            ...(annotations?.length ? { annotations } : {})
          },
    attachmentVersionIds: [
      ...new Set([
        ...body.attachmentVersionIds,
        ...blocks.filter((block) => block.type === 'attachment').map((block) => block.versionId)
      ])
    ]
  };
}

export interface SessionInputRouteContext {
  tenantId: string;
  actor: SessionActorRef;
  recover: SessionAdmissionStore['recoverConversation'];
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

export function sessionRecoveryView(
  session: SessionRecord,
  actorId: string,
  owner: boolean,
  historyFromInputSeq: number
) {
  const latest = session.conversationRecovery?.latest;
  if (
    !owner ||
    historyFromInputSeq > 1 ||
    latest?.actorId !== actorId ||
    session.nextInputSeq - 1 !== latest.throughInputSeq
  )
    return {};
  return { recovery: { id: latest.id, inputSeq: latest.inputSeq, draft: latest.draft } };
}

export const sessionRecoveryRoute: HostRoute<SessionInputRouteContext> = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/recovery',
  operation: 'session.recover',
  async handler(ctx, { params, body }) {
    const parsed = sessionRecoveryRequestSchema.safeParse(body);
    if (!parsed.success) throw new RouteError(400, 'invalid_request', '检查点请求不合法。');
    try {
      const { id, inputSeq, draft } = await ctx.recover({
        ...parsed.data,
        tenantId: ctx.tenantId,
        actorId: ctx.actor.id,
        sessionId: (params as { sessionId: string }).sessionId
      });
      return { id, inputSeq, draft };
    } catch (error) {
      if (!(error instanceof SessionError)) throw error;
      throw new RouteError(
        error.code === 'permission_denied' ? 403 : error.code === 'session_not_found' ? 404 : 409,
        error.code,
        error.message
      );
    }
  }
};

export const sessionInputRoutes = [
  sessionRecoveryRoute,
  createSessionDraftRoute,
  sessionSubmissionStatusRoute,
  sessionControlRoute
];
