import type { FastifyInstance } from 'fastify';
import type { StorageEngine } from '@keeco/storage';
import {
  readingPositionOf,
  visibleSessionTitle,
  contentVisible,
  contentSourceInputSeq,
  encodeCursor,
  decodeCursor,
  type SessionProjectionStore,
  type SessionTenantScope,
  type SessionStore
} from '@keeco/plugins/sessions';
import { z } from 'zod';
import {
  sessionMonitorQuery,
  listEnterpriseSessions,
  listRunHistory,
  listSessionAuthorizations,
  type SessionMonitorRequests
} from './management-session-queries.js';
import { managementRequestContext } from './management-credentials.js';

export function registerManagementSessionMonitor(
  app: FastifyInstance,
  options: {
    engine: StorageEngine;
    requests?: SessionMonitorRequests;
    workspaceId: string;
    store: SessionStore & SessionProjectionStore;
    hydrateItems?: (
      scope: SessionTenantScope,
      items: import('@keeco/contracts').SessionItemView[]
    ) => Promise<import('@keeco/contracts').SessionItemView[]>;
    permits: (user: { id: string; tenantId: string }, permission: string) => Promise<boolean>;
  }
) {
  const { engine, requests } = options;
  const base = '/api/v1/observability/sessions';
  const principal = async () => {
    const scope = managementRequestContext.getStore()?.scope;
    if (!scope?.tenantId) return null;
    return (await options.permits({ id: scope.userId, tenantId: scope.tenantId }, 'agent.manage'))
      ? scope
      : null;
  };
  app.get(base + '/run-history', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const actor = await principal();
    if (!actor) return reply.code(403).send({ error: { message: '需要企业智能体管理权限。' } });
    const parsed = z
      .object({
        before: z.string().datetime({ offset: true }).optional(),
        beforeId: z.string().min(1).max(200).optional(),
        runId: z.string().min(1).max(200).optional()
      })
      .refine((q) => Boolean(q.before) === Boolean(q.beforeId))
      .safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { message: '分页条件无效。' } });
    const history = await listRunHistory(engine, actor, options.workspaceId, {
      ...(parsed.data.beforeId ? { beforeId: parsed.data.beforeId } : {}),
      ...(parsed.data.runId ? { runId: parsed.data.runId } : {})
    });
    if (!(await principal()))
      return reply.code(403).send({ error: { message: '企业管理权限已变化。' } });
    return history;
  });
  app.get(base, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const actor = await principal();
    if (!actor) return reply.code(403).send({ error: { message: '需要企业智能体管理权限。' } });
    const parsed = sessionMonitorQuery.safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).send({ error: { message: '查询条件无效，请检查时间范围和分页。' } });
    const page = await listEnterpriseSessions(
      engine,
      requests,
      actor,
      options.workspaceId,
      parsed.data
    );
    if (!(await principal()))
      return reply.code(403).send({ error: { message: '企业管理权限已变化。' } });
    return page;
  });
  app.get(base + '/:sessionId/authorizations', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const actor = await principal();
    if (!actor) return reply.code(403).send({ error: { message: '需要企业智能体管理权限。' } });
    const { sessionId } = request.params as { sessionId: string };
    const parsed = z
      .object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        runId: z.string().min(1).max(200).optional(),
        callId: z.string().min(1).max(512).optional()
      })
      .refine((q) => Boolean(q.runId) === Boolean(q.callId))
      .safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { message: '分页无效。' } });
    const scope = { tenantId: actor.tenantId };
    const session = await options.store.getSession(scope, sessionId);
    if (
      !session ||
      session.workspaceId !== options.workspaceId ||
      session.lifecycle === 'tombstoned'
    )
      return reply.code(404).send({ error: { message: '会话不存在。' } });
    const page = await listSessionAuthorizations(
      engine,
      actor.tenantId,
      sessionId,
      parsed.data.page,
      parsed.data.runId && parsed.data.callId
        ? { runId: parsed.data.runId, callId: parsed.data.callId }
        : undefined
    );
    const after = await options.store.getSession(scope, sessionId);
    if (
      !(await principal()) ||
      !after ||
      after.lifecycle === 'tombstoned' ||
      after.workspaceId !== options.workspaceId
    )
      return reply.code(403).send({ error: { message: '企业管理权限已变化。' } });
    return page;
  });
  app.get(base + '/:sessionId/events', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const actor = await principal();
    if (!actor) return reply.code(403).send({ error: { message: '需要企业智能体管理权限。' } });
    const { sessionId } = request.params as { sessionId: string };
    const { cursor } = request.query as { cursor?: string };
    const scope = { tenantId: actor.tenantId };
    const access = async () => {
      const session = await options.store.getSession(scope, sessionId);
      if (
        !session ||
        session.workspaceId !== options.workspaceId ||
        session.lifecycle === 'tombstoned'
      )
        return null;
      const memberships = await options.store.listMemberships(scope, sessionId);
      const position = readingPositionOf(session, memberships, 'human', actor.userId);
      return {
        position,
        session,
        title: visibleSessionTitle(
          session.title,
          session.titleSource,
          position?.historyFromInputSeq
        )
      };
    };
    const before = await access();
    if (!before) return reply.code(404).send({ error: { message: '会话不存在或不可见。' } });
    const binding = {
      v: 1 as const,
      tenantId: actor.tenantId,
      principalType: 'human',
      principalId: actor.userId,
      resourceKind: 'enterprise-session-monitor',
      resourceId: sessionId,
      authorization: JSON.stringify([before.session.policyRevision, before.position]),
      projection: '1'
    };
    let afterSeq = -1;
    if (cursor) {
      let decoded;
      try {
        decoded = decodeCursor(cursor);
      } catch {
        return reply.code(400).send({ error: { message: '执行记录游标无效，请重新读取。' } });
      }
      if (
        decoded.tenantId !== binding.tenantId ||
        decoded.principalId !== binding.principalId ||
        decoded.resourceId !== sessionId ||
        decoded.resourceKind !== binding.resourceKind
      )
        return reply.code(400).send({ error: { message: '执行记录游标与当前会话不匹配。' } });
      if (decoded.authorization !== binding.authorization)
        return { title: before.title, cursor: '', reset: true, events: [] };
      afterSeq = Number(decoded.position);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1)
        return reply.code(400).send({ error: { message: '执行记录游标无效。' } });
    }
    // Management permission releases execution metadata across this enterprise.
    // Private input/question text still requires the original audience/history grant.
    const page = await options.store.listEvents(scope, sessionId, { afterSeq, limit: 100 });
    const facts =
      requests && page.events.length
        ? await requests.facts(
            scope.tenantId,
            sessionId,
            page.events.map((event) => event.seq)
          )
        : undefined;
    const summary = (
      await listEnterpriseSessions(
        engine,
        requests,
        actor,
        options.workspaceId,
        sessionMonitorQuery.parse({}),
        sessionId
      )
    ).sessions.find((s) => s.id === sessionId);
    const messageIds = page.events.flatMap((event) =>
      before.position &&
      event.itemId &&
      contentVisible(
        before.position,
        event.audience ?? 'members',
        contentSourceInputSeq(event.payload)
      )
        ? [event.itemId]
        : []
    );
    const messageItems =
      messageIds.length && before.position
        ? (
            await options.store.listItems(scope, sessionId, { itemIds: messageIds, limit: 100 })
          ).filter(
            (item) =>
              (item.kind === 'agent_message' || item.kind === 'user_message') &&
              contentVisible(before.position!, item.audience, contentSourceInputSeq(item.payload))
          )
        : [];
    const hydrated =
      options.hydrateItems && messageItems.length
        ? await options.hydrateItems(scope, messageItems)
        : messageItems;
    const textByItem = new Map(
      hydrated.map((item) => [item.itemId, (item.payload as { text?: unknown } | null)?.text])
    );
    const after = await access();
    if (!after || !(await principal()))
      return reply.code(403).send({ error: { message: '会话读取权限已变化。' } });
    const reset =
      after.session.policyRevision !== before.session.policyRevision ||
      JSON.stringify(before.position) !== JSON.stringify(after.position);
    return {
      title: after.title,
      cursor: encodeCursor({
        ...binding,
        watermark: String(page.lastSeq),
        position: String(page.events.at(-1)?.seq ?? afterSeq)
      }),
      session: summary && { ...summary, title: after.title },
      contentAccess: Boolean(after.position),
      reset,
      events: reset
        ? []
        : page.events.map((event) => {
            const payload = (event.payload ?? {}) as Record<string, unknown>;
            const approval = payload['approval'] as Record<string, unknown> | null;
            const field = (value: unknown) => (typeof value === 'string' ? value : undefined);
            const note =
              field(approval?.['reason']) ??
              (after.position &&
              contentVisible(
                after.position,
                event.audience ?? 'members',
                contentSourceInputSeq(payload)
              )
                ? (event.itemId && field(textByItem.get(event.itemId))) ||
                  (event.type === 'question.asked'
                    ? field(payload['question'])
                    : event.type === 'input.accepted'
                      ? field(payload['excerpt'])
                      : undefined)
                : undefined) ??
              // Sizes and outcome only; this row never carries conversation content.
              (event.type === 'context.compaction'
                ? [
                    field(payload['title']),
                    field(
                      (payload['compaction'] as Record<string, unknown> | undefined)?.['reason']
                    )
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                : undefined);
            return {
              note: note && note.length > 600 ? note.slice(0, 600) + '…' : note,
              seq: String(event.seq),
              type: event.type,
              at: new Date(event.occurredAt).toISOString(),
              runId:
                field(payload['runId']) ??
                field(payload['targetRunId']) ??
                field(payload['askedByRun']) ??
                field((event.cause as Record<string, unknown> | undefined)?.['runId']) ??
                (event.source.kind === 'run' ? event.source.id : undefined),
              kind: field(payload['kind']),
              status: field(payload['status']),
              disposition: field(payload['disposition']),
              name: field(payload['modelName']) ?? field(payload['tool']),
              approval: field(approval?.['status']),
              callId: field(payload['callId']),
              actorId: event.actor.id,
              requests: facts?.get(event.seq)?.map((trace) => trace.id) ?? [],
              requestFacts: facts?.get(event.seq) ?? []
            };
          })
    };
  });
}
