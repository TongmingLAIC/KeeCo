import { visibleSessionTitle } from './title.js';
import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { answerContinuationOf } from './admission.js';
import { sessionRecoveryView } from './input-routes.js';
import {
  sameSessionAccess,
  sessionAccess,
  sessionMetadata,
  type SessionManagementContext
} from './management-routes.js';
import type { SessionService } from './service.js';
import type { SessionRecord } from './domain.js';
import type { ReadingPosition } from './policy.js';

export interface SessionDetailContext extends SessionManagementContext {
  service: Pick<SessionService, 'turnTaskMode'>;
  forkOrigin?(
    record: SessionRecord,
    position: ReadingPosition
  ): Promise<{
    sourceSessionId: string | null;
    sourceTitle: string | null;
    throughSeq: number;
    messages: readonly unknown[];
  } | null>;
}

export async function readSessionDetail(
  ctx: SessionDetailContext,
  sessionId: string,
  query: Record<string, unknown>
) {
  const { store, actor, tenantId, admission, service } = ctx;
  const subject = { tenantId, userId: actor.id };
  return ctx.withPermission('sessions.read', async () => {
    const initial = await sessionAccess(ctx, sessionId);
    if (!initial.ok) throw new RouteError(initial.status, initial.code, initial.message);
    // The snapshot must not acknowledge events committed after its first read.
    const eventHead = await store.eventHead(initial.scope, sessionId);
    const probed = await sessionAccess(ctx, sessionId);
    if (!probed.ok) throw new RouteError(probed.status, probed.code, probed.message);
    const { scope, record: session, access: position } = probed;
    const after = Number(query['afterInputSeq']);
    const size = Number(query['limit']);
    const limit = Number.isInteger(size) && size > 0 ? Math.min(size, 1000) : 100;
    const inputs = await admission.listInputs(scope, sessionId, {
      historyFromInputSeq: position.historyFromInputSeq,
      pendingOnly: query['pendingOnly'] === 'true' || query['pendingOnly'] === true,
      afterSeq: Math.max(
        Number.isSafeInteger(after) ? after : 0,
        position.historyFromInputSeq - 1,
        0
      ),
      limit,
      withAuthorityCeiling: true
    });
    const liveRun = await admission.liveRootRun(scope, sessionId);
    const origin = await ctx.forkOrigin?.(session, position);
    const summary = (await sessionMetadata(ctx, [subject], [session]))(session);
    const nativeHistory = summary.externalAgent
      ? await ctx.nativeSources?.history(subject, session.id)
      : undefined;
    const [lastAuthorityInput] = await admission.listInputs(scope, sessionId, {
      afterSeq: session.nextInputSeq - 2,
      historyFromInputSeq: position.historyFromInputSeq,
      limit: 1,
      withAuthorityCeiling: true
    });
    const lastTaskMode = lastAuthorityInput
      ? await service.turnTaskMode(scope, lastAuthorityInput, position.historyFromInputSeq)
      : undefined;
    const current = await sessionAccess(ctx, sessionId);
    if (!current.ok) throw new RouteError(current.status, current.code, current.message);
    if (!sameSessionAccess(probed, current))
      throw new RouteError(403, 'permission_denied', '会话权限已变更，请重新读取。');
    return {
      session: {
        ...summary,
        ...(ctx.subjects?.some((m) => m.tenantId === tenantId && m.userId === actor.id)
          ? { viewer: subject }
          : {}),
        title: visibleSessionTitle(
          session.title,
          session.titleSource,
          position.historyFromInputSeq
        ),
        ...(summary.externalAgent && session.nextInputSeq === 1
          ? { externalHistoryOnly: true }
          : {}),
        ...(nativeHistory ? { nativeHistory } : {}),
        ...(session.agentDraftTarget && session.ownerId === actor.id
          ? { agentDraftTarget: { ...session.agentDraftTarget, tenantId } }
          : {}),
        lastTaskMode,
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        stopEpoch: session.stopEpoch,
        dispatchPaused: session.dispatchPaused ?? false,
        ...sessionRecoveryView(
          session,
          actor.id,
          probed.role === 'owner',
          position.historyFromInputSeq
        ),
        ...(origin
          ? {
              forkOrigin: {
                sourceSessionId: origin.sourceSessionId,
                sourceTitle: origin.sourceTitle,
                throughSeq: origin.throughSeq,
                inheritedMessages: origin.messages.length
              }
            }
          : {})
      },
      role: probed.role,
      liveRun,
      hasMoreInputs: inputs.length === limit,
      inputs: inputs.map((input) => ({
        taskMode: (input.authorityCeiling as { executionOptions?: { taskMode?: string } } | null)
          ?.executionOptions?.taskMode,
        id: input.id,
        inputSeq: input.inputSeq,
        kind: input.kind,
        text:
          typeof input.content === 'string'
            ? input.content
            : (input.content as { text?: string } | null)?.text,
        attachmentVersionIds: input.attachmentVersionIds,
        queuePosition: input.queuePosition ?? null,
        status: input.status,
        targetRunId: input.targetRunId,
        claim: input.claim,
        questionContinuation: answerContinuationOf(
          { type: input.actorType, id: input.actorId, authorityCeiling: input.authorityCeiling },
          input.content
        ),
        blockedReason: input.blockedReason,
        createdAt: input.createdAt.toISOString()
      })),
      eventHead
    };
  });
}

export const sessionDetailRoute = {
  method: 'GET',
  path: '/api/v1/sessions/:sessionId',
  operation: 'session.detail',
  handler: (ctx, { params, query }) =>
    readSessionDetail(
      ctx,
      (params as { sessionId: string }).sessionId,
      query as Record<string, unknown>
    )
} satisfies HostRoute<SessionDetailContext>;
