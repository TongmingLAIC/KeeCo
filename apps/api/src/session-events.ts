import { channel } from 'node:diagnostics_channel';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sessionItemsHttpQuerySchema } from '@keeco/contracts/session-events';
import { startHarnessTiming } from '@keeco/harness/core';
import { SessionPreviewPoll } from './session-preview-poll.js';
import {
  sessionApplicationFor,
  sessionApplicationFailureOf,
  type SessionHttpApplication,
  type SessionApplicationPermission
} from './session-application-policy.js';
import type {
  SessionEventsPage,
  SessionPreviewFrame,
  SessionStreamEnvelope
} from '@keeco/contracts';
import { MemoryCallError, memoryCallRoute, type MemoryCallReader } from '@keeco/execution-plane';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import readers, {
  type ReadRecordedToolActivity
} from '@keeco/plugins/composition/bindings/session.activity';
import {
  SessionEventReader,
  readSessionItems,
  SessionItemProjection,
  SessionPreviewHub,
  readingPositionOf,
  type SessionEventAccess,
  type SessionRecord,
  type SessionProjectionStore,
  type SessionStore,
  type SessionTenantScope
} from '@keeco/session';

/**
 * US06 session event surface (contract §12.8 / UX §12): the durable tail with
 * opaque audience/policy-bound cursors, the rebuildable item projection, and
 * the SSE envelope stream that separates durable events from droppable
 * preview frames and resync notices.
 *
 * The routes stay thin: the reader owns cursor semantics, the projection owns
 * item folding, the hub owns transient frames. Nothing here writes execution
 * facts. Access is membership-derived per request AND re-derived per poll —
 * a membership change must narrow an open stream, not just future ones.
 */

interface RouteFailure {
  status: number;
  code: string;
  message: string;
}

export interface SessionEventRouteOptions extends SessionHttpApplication {
  /** Same authenticated principal and interaction owner as the Run routes. */
  connectionRequests?: {
    principalOf: (
      request: FastifyRequest,
      actor: { tenantId: string; userId: string }
    ) => import('@keeco/agent-runtime').ExecutionPrincipal | null;
    interactions: Pick<import('@keeco/genui').GenuiConnectionInteractionsPort, 'listSession'>;
  };
  /** Read-only observation owned by a mounted adapter; never starts external work. */
  observeActivity?: (
    actor: { tenantId: string; userId: string },
    sessionId: string
  ) => Promise<unknown>;
  memoryCalls?: () => MemoryCallReader | undefined;
  /** Reconcile existing execution receipts into rebuildable Session events. */
  reconcileMessages?: (scope: SessionTenantScope, sessionId: string) => Promise<void>;
  /** Read-model refresh independent of the long-running dispatch pump. */
  refreshActivity?: (scope: SessionTenantScope, sessionId: string) => Promise<void>;
  previewVisible?: (
    scope: SessionTenantScope,
    sessionId: string,
    frame: SessionPreviewFrame,
    access: SessionEventAccess,
    runVisibility: Map<string, boolean>
  ) => Promise<boolean>;
  /** Authorized items are hydrated from their existing fact owners. */
  hydrateItems?: (
    scope: SessionTenantScope,
    items: import('@keeco/contracts').SessionItemView[]
  ) => Promise<import('@keeco/contracts').SessionItemView[]>;
  workspaceId?: string;
  store: SessionStore & SessionProjectionStore;
  reader: SessionEventReader;
  projection: SessionItemProjection;
  hub: SessionPreviewHub;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  /** Revalidate the specific credential that opened a live subscription. */
  streamCredentialActive?: (request: FastifyRequest) => Promise<boolean>;
  /** Run the synchronous wire write under the host's live credential and policy locks. */
  discloseStreamContent?: (
    request: FastifyRequest,
    actor: { tenantId: string; userId: string },
    publish: () => void
  ) => Promise<void>;
  /** Concurrent SSE streams this process admits (default 200). */
  maxStreams?: number;
  /** Durable-tail poll cadence in ms (default 1000). */
  pollIntervalMs?: number;
  /** Heartbeat cadence in ms (default 15000). */
  heartbeatMs?: number;
  now?: () => Date;
}

export { sessionRunPreviewVisibility } from '@keeco/session';

export function registerSessionEventRoutes(
  app: FastifyInstance,
  options: SessionEventRouteOptions
): void {
  const { store, reader, projection, hub, resolveActor } = options;
  mountHostRoutes(app, [memoryCallRoute], {
    context(request) {
      const actor = resolveActor(request);
      if (!actor) throw new RouteError(401, 'authentication_required', '请先登录。');
      const refuse = (denied: RouteFailure | undefined) => {
        if (denied) throw new RouteError(denied.status, denied.code, denied.message);
      };
      return {
        async read(sessionId, itemId) {
          refuse(await applicationDenied(request, actor, ['sessions.read']));
          const service = options.memoryCalls?.();
          if (!service) throw new MemoryCallError('memory_call_unavailable');
          const result = await sessionApplicationFor(options, request).withPermissions(
            actor,
            ['sessions.read'],
            () => service.read(actor, sessionId, itemId)
          );
          refuse(await applicationDenied(request, actor, ['sessions.read']));
          return result;
        }
      };
    },
    invalid: () => new RouteError(400, 'invalid_request', '请求内容无效，请检查后重试。'),
    failure(error) {
      const application = sessionApplicationFailureOf(error);
      if (!application) throw error;
      return new RouteError(application.status, application.code, application.message);
    }
  });
  const maxStreams = options.maxStreams ?? 200;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const streams = new Set<() => void>();
  const previewPoll = new SessionPreviewPoll(hub);
  app.addHook('onClose', async () => previewPoll.close());
  // Message reconciliation is recovery for receipts the live path missed. It
  // scans the session's runs, so concurrent readers share one pass and a pass
  // finished in the last few seconds stands for the next read.
  const reconciles = new Map<string, { at: number; pending?: Promise<void> }>();
  const reconcileMessages = (scope: SessionTenantScope, sessionId: string): Promise<void> => {
    if (!options.reconcileMessages) return Promise.resolve();
    const key = `${scope.tenantId}\u0000${sessionId}`;
    const state = reconciles.get(key);
    if (state?.pending) return state.pending;
    if (state && Date.now() - state.at < 3_000) return Promise.resolve();
    const pending = options.reconcileMessages(scope, sessionId).finally(() => {
      reconciles.set(key, { at: Date.now() });
      if (reconciles.size > 4096) reconciles.clear();
    });
    reconciles.set(key, { at: state?.at ?? 0, pending });
    return pending;
  };

  const failure = (request: FastifyRequest, reply: FastifyReply, error: RouteFailure) => {
    reply.code(error.status).send({
      error: { code: error.code, message: error.message, requestId: request.id }
    });
  };

  /**
   * Task8 §4: current-application check for the event/timeline surfaces. The
   * principal is the already-resolved route identity; non-application errors
   * keep their original propagation.
   */
  const applicationDenied = async (
    request: FastifyRequest,
    principal: { tenantId: string; userId: string },
    permissions: readonly SessionApplicationPermission[]
  ): Promise<RouteFailure | undefined> => {
    try {
      await sessionApplicationFor(options, request).withPermissions(principal, permissions, () =>
        Promise.resolve()
      );
    } catch (error) {
      const application = sessionApplicationFailureOf(error);
      if (application) return application;
      throw error;
    }
    return undefined;
  };

  /**
   * Membership-derived reader access, via the ONE shared derivation (US08
   * policy.ts): routes, context assembly, summaries and exports all decide
   * visibility through `readingPositionOf`, so this stream can never disagree
   * with the model-input gate or the export scope.
   */
  const accessFor = async (
    scope: SessionTenantScope,
    userId: string,
    sessionId: string
  ): Promise<
    | {
        ok: true;
        access: SessionEventAccess;
        policyRevision: number;
        head: number;
        session: SessionRecord;
      }
    | RouteFailure
  > => {
    const session = await store.getSession(scope, sessionId);
    if (!session || session.lifecycle === 'tombstoned') {
      return { status: 404, code: 'session_not_found', message: '会话不存在。' };
    }
    const memberships = await store.listMemberships(scope, sessionId);
    const position = readingPositionOf(session, memberships, 'human', userId);
    if (!position) {
      return { status: 403, code: 'permission_denied', message: '无权访问该会话。' };
    }
    // Event zero is a real event. An empty log must subscribe before it.
    return {
      ok: true,
      access: position,
      policyRevision: session.policyRevision,
      head: session.nextEventSeq - 1,
      session
    };
  };

  app.get('/api/v1/sessions/:sessionId/context-statistics', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const principal = resolveActor(request);
    if (!principal)
      return failure(request, reply, {
        status: 401,
        code: 'authentication_required',
        message: '需要登录后使用会话。'
      });
    const denied = await applicationDenied(request, principal, ['sessions.read']);
    if (denied) return failure(request, reply, denied);
    const { sessionId } = request.params as { sessionId: string };
    const scope = { tenantId: principal.tenantId };
    const probed = await accessFor(scope, principal.userId, sessionId);
    if (!('ok' in probed)) return failure(request, reply, probed);
    await Promise.all([
      reconcileMessages(scope, sessionId),
      options.refreshActivity?.(scope, sessionId)
    ]);
    await projection.advance(scope, sessionId);
    const statistics = await reader.contextStatistics(scope, sessionId, probed.access, store);
    const current = await accessFor(scope, principal.userId, sessionId);
    if (!('ok' in current)) return failure(request, reply, current);
    if (
      current.policyRevision !== probed.policyRevision ||
      current.access.audience !== probed.access.audience ||
      current.access.historyFromInputSeq !== probed.access.historyFromInputSeq
    )
      return failure(request, reply, {
        status: 409,
        code: 'policy_changed',
        message: '会话权限已变化，请重新读取。'
      });
    const deniedAfter = await applicationDenied(request, principal, ['sessions.read']);
    return deniedAfter ? failure(request, reply, deniedAfter) : reply.send(statistics);
  });

  // A dashboard read must not reconcile and download every session's history.
  // Select candidates in storage, then use the same audience/history gate as the timeline.
  app.get('/api/v1/session-attention', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const principal = resolveActor(request);
    if (!principal)
      return failure(request, reply, {
        status: 401,
        code: 'AUTHENTICATION_REQUIRED',
        message: '需要登录后使用会话。'
      });
    const denied = await applicationDenied(request, principal, ['sessions.read']);
    if (denied) return failure(request, reply, denied);
    const query = request.query as Record<string, string | undefined>;
    if (
      (query['sessionIds'] !== undefined && typeof query['sessionIds'] !== 'string') ||
      (query['cursor'] !== undefined && typeof query['cursor'] !== 'string')
    )
      return failure(request, reply, {
        status: 400,
        code: 'invalid_query',
        message: '查询参数无效。'
      });
    const sessionIds =
      query['sessionIds'] === undefined
        ? undefined
        : query['sessionIds'].split(',').filter(Boolean);
    if (sessionIds && sessionIds.length > 200)
      return failure(request, reply, {
        status: 400,
        code: 'invalid_session_filter',
        message: '一次最多查询 200 个会话。'
      });
    const subjects = request.resourceActors ?? [principal];
    const page = await store.listSessions(
      { tenantId: principal.tenantId, workspaceId: options.workspaceId ?? 'default' },
      principal.userId,
      {
        subjects,
        attentionOnly: true,
        limit: 20,
        ...(query['cursor'] ? { cursor: query['cursor'] } : {}),
        ...(sessionIds ? { sessionIds } : {})
      }
    );
    const sessions: import('@keeco/contracts').SessionAttentionPage['sessions'] = [];
    let failed = 0;
    for (let offset = 0; offset < page.sessions.length; offset += 4) {
      await Promise.all(
        page.sessions.slice(offset, offset + 4).map(async (session) => {
          const subject = subjects.find((candidate) => candidate.tenantId === session.tenantId);
          if (!subject) return;
          const scope = { tenantId: session.tenantId };
          try {
            const access = await accessFor(scope, subject.userId, session.id);
            if (!('ok' in access)) return;
            // Viewers cannot answer questions or approve operations.
            if (access.access.audience === 'members') return;
            await options.refreshActivity?.(scope, session.id);
            await projection.advance(scope, session.id);
            let through = -1;
            const items: import('@keeco/contracts').SessionItemView[] = [];
            for (;;) {
              const result = await reader.items(scope, session.id, access.access, store, {
                afterSeq: through,
                attentionOnly: true,
                limit: 200
              });
              items.push(...result.items);
              through = result.through;
              if (!result.hasMore) break;
            }
            const connectionOwner = options.connectionRequests;
            const executionPrincipal = connectionOwner?.principalOf(request, subject);
            const connections =
              connectionOwner &&
              executionPrincipal &&
              executionPrincipal.tenantId === session.tenantId &&
              executionPrincipal.subject.kind === 'user' &&
              executionPrincipal.subject.id === subject.userId
                ? (
                    (await connectionOwner.interactions.listSession({
                      sessionId: session.id,
                      principal: executionPrincipal
                    })) ?? []
                  ).filter(
                    (row) =>
                      ['pending', 'selected'].includes(row.status) &&
                      Date.parse(row.expiresAt) > Date.now()
                  )
                : [];
            if (!items.length && !connections.length) return;
            const hydrated = options.hydrateItems
              ? await options.hydrateItems(scope, items)
              : items;
            const current = await accessFor(scope, subject.userId, session.id);
            if (!('ok' in current)) return;
            if (
              current.policyRevision !== access.policyRevision ||
              current.access.audience !== access.access.audience ||
              current.access.historyFromInputSeq !== access.access.historyFromInputSeq
            ) {
              failed++;
              return;
            }
            if (current.session.lifecycle !== 'open') return;
            sessions.push({
              detail: {
                session: {
                  id: session.id,
                  title: current.session.title,
                  lifecycle: current.session.lifecycle,
                  stopEpoch: current.session.stopEpoch
                },
                role: current.access.audience === 'owner' ? 'owner' : 'editor'
              },
              items: hydrated,
              ...(connections.length ? { connections } : {})
            });
          } catch (error) {
            request.log.warn(
              { err: error, sessionId: session.id },
              'Session attention read failed'
            );
            failed++;
          }
        })
      );
    }
    const order = new Map(page.sessions.map((session, index) => [session.id, index]));
    sessions.sort((a, b) => order.get(a.detail.session.id)! - order.get(b.detail.session.id)!);
    // Complete-projection recheck: titles/items were hydrated across awaits.
    const deniedAfter = await applicationDenied(request, principal, ['sessions.read']);
    if (deniedAfter) return failure(request, reply, deniedAfter);
    return { sessions, failed, nextCursor: page.nextCursor };
  });

  // ---- Durable tail: JSON pages + SSE stream on one path -----------------------------

  app.get('/api/v1/sessions/:sessionId/events', async (request, reply) => {
    const principal = resolveActor(request);
    if (!principal) {
      return failure(request, reply, {
        status: 401,
        code: 'AUTHENTICATION_REQUIRED',
        message: '需要登录后使用会话。'
      });
    }
    // Covers both the JSON page and the SSE subscription start.
    const denied = await applicationDenied(request, principal, ['sessions.read']);
    if (denied) return failure(request, reply, denied);
    const { sessionId } = request.params as { sessionId: string };
    const scope: SessionTenantScope = { tenantId: principal.tenantId };
    const probed = await accessFor(scope, principal.userId, sessionId);
    if (!('ok' in probed)) return failure(request, reply, probed);
    const query = request.query as Record<string, string | undefined>;
    const previewSeq = query['previewSeq'] === undefined ? undefined : Number(query['previewSeq']);
    if (previewSeq !== undefined && (!Number.isSafeInteger(previewSeq) || previewSeq < 0))
      return failure(request, reply, {
        status: 400,
        code: 'invalid_preview_cursor',
        message: '预览游标无效。'
      });
    if (previewSeq !== undefined) previewPoll.capture(sessionId);
    const accept = String(request.headers.accept ?? '');
    if (query['stream'] === '1' || accept.includes('text/event-stream')) {
      // A reader that loads its item snapshot after subscribing asks for the
      // live head: replaying the whole log first would delay every new fact.
      const startCursor =
        query['cursor'] ??
        (query['from'] === 'head'
          ? await reader.cursorAt(scope, sessionId, probed.access, probed.head)
          : undefined);
      return streamTail(
        request,
        reply,
        scope,
        sessionId,
        startCursor,
        probed.access,
        principal.userId
      );
    }
    const limit = Number(query['limit']);
    const startCursor =
      query['cursor'] ??
      (query['from'] === 'head'
        ? await reader.cursorAt(scope, sessionId, probed.access, probed.head)
        : undefined);
    const { page } = await reader.pageWithReason(scope, sessionId, probed.access, {
      ...(startCursor !== undefined ? { cursor: startCursor } : {}),
      ...(Number.isInteger(limit) && limit > 0 ? { limit } : {})
    });
    const runVisibility = new Map<string, boolean>();
    const previews =
      previewSeq === undefined
        ? undefined
        : await previewPoll.read(
            sessionId,
            previewSeq,
            Math.max(0, 56 * 1024 - Buffer.byteLength(JSON.stringify(page))),
            (frame) =>
              options.previewVisible
                ? deadline(
                    options.previewVisible(scope, sessionId, frame, probed.access, runVisibility)
                  )
                : Promise.resolve(
                    probed.access.historyFromInputSeq === 0 && probed.access.audience === 'owner'
                  ),
            query['from'] === 'head'
          );
    const current = await accessFor(scope, principal.userId, sessionId);
    if (!('ok' in current)) return failure(request, reply, current);
    if (
      current.access.audience !== probed.access.audience ||
      current.access.historyFromInputSeq !== probed.access.historyFromInputSeq
    )
      return failure(request, reply, {
        status: 409,
        code: 'policy_changed',
        message: '会话权限已变化，请重新读取。'
      });
    // D14: the page and previews were hydrated across awaits — recheck before
    // the complete projection leaves the process.
    const deniedAfter = await applicationDenied(request, principal, ['sessions.read']);
    if (deniedAfter) return failure(request, reply, deniedAfter);
    return reply.send(previews ? { ...page, ...previews } : (page satisfies SessionEventsPage));
  });

  const itemStage = channel('keeco.session.items.stage');
  // ---- Items: the semantic timeline (rebuildable projection) --------------------------

  app.get('/api/v1/sessions/:sessionId/items', async (request, reply) => {
    const endRead = startHarnessTiming('session.items.total');
    const started = performance.now();
    const stages: Record<string, number> = {};
    const measure = async <T>(name: string, read: () => Promise<T>): Promise<T> => {
      const endStage = startHarnessTiming(`session.items.${name}`);
      const at = performance.now();
      try {
        return await (itemStage.hasSubscribers ? itemStage.runStores(name, read) : read());
      } finally {
        stages[name] = Math.round(performance.now() - at);
        endStage?.();
      }
    };
    try {
      const principal = resolveActor(request);
      if (!principal) {
        return failure(request, reply, {
          status: 401,
          code: 'AUTHENTICATION_REQUIRED',
          message: '需要登录后使用会话。'
        });
      }
      const denied = await applicationDenied(request, principal, ['sessions.read']);
      if (denied) return failure(request, reply, denied);
      const { sessionId } = request.params as { sessionId: string };
      const scope: SessionTenantScope = { tenantId: principal.tenantId };
      const parsed = sessionItemsHttpQuerySchema.safeParse(request.query);
      if (!parsed.success)
        return failure(request, reply, {
          status: 400,
          code: 'invalid_query',
          message: '会话时间线查询参数无效。'
        });
      const result = await readSessionItems<RouteFailure>({
        scope,
        sessionId,
        query: parsed.data,
        store,
        reader,
        projection,
        measure,
        authorize: () => accessFor(scope, principal.userId, sessionId),
        reconcileMessages: () => reconcileMessages(scope, sessionId),
        refreshActivity: () => options.refreshActivity?.(scope, sessionId) ?? Promise.resolve(),
        hydrateItems: (items) => options.hydrateItems?.(scope, items) ?? Promise.resolve(items),
        readActivity(call) {
          for (const read of readers as readonly ReadRecordedToolActivity[]) {
            const activity = read(call);
            if (activity) return activity;
          }
          return undefined;
        }
      });
      if ('status' in result) return failure(request, reply, result);
      const deniedAfter = await applicationDenied(request, principal, ['sessions.read']);
      if (deniedAfter) return failure(request, reply, deniedAfter);
      return reply.send(result);
    } finally {
      endRead?.();
      request.log.info(
        {
          metric: 'session.items.read',
          elapsedMs: Math.round(performance.now() - started),
          stages
        },
        'Session items read'
      );
    }
  });

  // ---- SSE stream ---------------------------------------------------------------------

  const streamTail = async (
    request: FastifyRequest,
    reply: FastifyReply,
    scope: SessionTenantScope,
    sessionId: string,
    startCursor: string | undefined,
    initialAccess: SessionEventAccess,
    userId: string
  ): Promise<FastifyReply> => {
    if (streams.size >= maxStreams) {
      return reply.code(503).send({
        error: {
          code: 'STREAM_LIMIT',
          message: '实时连接数量已达上限，请稍后重试。',
          requestId: request.id
        }
      });
    }
    let access: SessionEventAccess = initialAccess;
    let cursor: string | undefined = startCursor;
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      'x-request-id': request.id
    });
    reply.raw.flushHeaders();

    let closed = false;
    let lastHead: number | undefined;
    let lastPolicyRevision: number | undefined;
    let lastActivityRefresh = 0;
    let previewActiveUntil = 0;
    let pollTimer: ReturnType<typeof setInterval> | undefined = undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined = undefined;
    let unsubscribe: () => void = () => {};
    let observing = false;
    // D14: while the Sessions application permission is denied this stream
    // carries only non-content control frames (heartbeat/resync); previews and
    // durable event pages stop until the permission is granted again.
    let applicationClosed = false;
    const pendingPreviews = new Map<string, { frame: SessionPreviewFrame; bytes: number }>();
    let previewBytes = 0;
    let previewGeneration = 0;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    const invalidatePreviews = () => {
      previewGeneration++;
      pendingPreviews.clear();
      previewBytes = 0;
    };
    const close = () => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      unsubscribe();
      clearTimeout(previewTimer);
      invalidatePreviews();
      streams.delete(close);
      reply.raw.end();
      const destroy = setTimeout(() => {
        if (!reply.raw.destroyed) reply.raw.destroy();
      }, 1000);
      destroy.unref();
    };

    /** Synchronous whole-frame write, so frames never interleave on the wire.
     * A short burst may exceed the socket buffer; a reader that falls this far
     * behind reconnects from its durable cursor instead of growing memory. */
    const emit = (envelope: SessionStreamEnvelope, sseId?: string) => {
      if (closed) return;
      const id = sseId !== undefined ? `id: ${sseId}\n` : '';
      const frame = `${id}event: session\ndata: ${JSON.stringify(envelope).replace(/\n/g, '\\n')}\n\n`;
      reply.raw.write(frame);
      if (reply.raw.writableLength > 2 * 1024 * 1024) close();
    };

    // Serialized tail: durable reads and their writes run in order, so pages
    // and heartbeats keep their sequence.
    let tail: Promise<void> = Promise.resolve();
    const enqueue = (step: () => Promise<void>): void => {
      if (closed) return;
      tail = tail.then(() => deadline(step())).catch(() => close());
    };

    const credentialActive = async () => {
      if (closed) return false;
      if (options.streamCredentialActive && !(await options.streamCredentialActive(request))) {
        close();
        return false;
      }
      return !closed;
    };
    const disclose = async (publish: () => void) => {
      if (options.discloseStreamContent) {
        try {
          await options.discloseStreamContent(
            request,
            { tenantId: scope.tenantId, userId },
            publish
          );
        } catch (error) {
          // An application denial is resumable; a dead credential ends the subscription.
          if (!sessionApplicationFailureOf(error)) close();
        }
      } else if (await credentialActive()) publish();
    };
    const poll = async (): Promise<void> => {
      if (!(await credentialActive())) return;
      // Re-derive access every poll: revocation narrows an OPEN stream, and a
      // policy change surfaces as resync instead of silent re-scoping.
      const rederived = await accessFor(scope, userId, sessionId);
      if (!('ok' in rederived)) {
        close();
        return;
      }
      // D14: the application permission is re-checked on every beat. A revoke
      // surfaces through the existing resync contract and the stream keeps
      // only non-content control frames; a later grant resumes from a fresh
      // cursor so the client rebuilds through the guarded JSON reads.
      const applicationFailure = await applicationDenied(
        request,
        { tenantId: scope.tenantId, userId },
        ['sessions.read']
      );
      if (applicationFailure) {
        if (!applicationClosed) {
          applicationClosed = true;
          invalidatePreviews();
          emit({
            kind: 'resync_required',
            reason: 'policy_changed',
            policyRevision: rederived.policyRevision
          });
        }
        return;
      }
      if (applicationClosed) {
        applicationClosed = false;
        cursor = undefined;
        invalidatePreviews();
        lastHead = undefined;
        lastPolicyRevision = undefined;
        emit({
          kind: 'resync_required',
          reason: 'policy_changed',
          policyRevision: rederived.policyRevision
        });
      }
      const accessChanged =
        rederived.access.audience !== access.audience ||
        rederived.access.historyFromInputSeq !== access.historyFromInputSeq;
      if (accessChanged) invalidatePreviews();
      access = rederived.access;
      if (!observing && options.observeActivity) {
        observing = true;
        // Collection can exceed an SSE heartbeat. The plugin coalesces readers;
        // a later tail poll picks up persisted facts, with access checked again.
        void options
          .observeActivity({ ...scope, userId }, sessionId)
          .catch(() => {})
          .finally(() => {
            observing = false;
          });
      }
      const now = Date.now();
      if (now - lastActivityRefresh >= (now < previewActiveUntil ? pollIntervalMs : 5_000)) {
        await options.refreshActivity?.(scope, sessionId);
        lastActivityRefresh = now;
      }
      const head = rederived.head;
      // Revocation is still checked every beat. Skip projection reads when the durable
      // head (nextEventSeq - 1, committed atomically with session events) and access/policy state are unchanged.
      if (!accessChanged && rederived.policyRevision === lastPolicyRevision && head === lastHead)
        return;
      lastHead = head;
      lastPolicyRevision = rederived.policyRevision;
      // Drain a backlog in one tick instead of one bounded page per second.
      for (let pages = 0; pages < 20 && !closed; pages++) {
        const { page, resync } = await reader.pageWithReason(
          scope,
          sessionId,
          access,
          cursor !== undefined ? { cursor } : {}
        );
        if (page.events.some((event) => event.source.kind === 'run')) await flushRunPreviews();
        if (closed) return;
        // Membership may change while the durable page is being read, even on empty pages.
        const confirmed = await accessFor(scope, userId, sessionId);
        if (!('ok' in confirmed)) {
          close();
          return;
        }
        if (
          confirmed.access.audience !== access.audience ||
          confirmed.access.historyFromInputSeq !== access.historyFromInputSeq
        ) {
          cursor = undefined;
          lastHead = undefined;
          lastPolicyRevision = undefined;
          invalidatePreviews();
          emit({
            kind: 'resync_required',
            reason: 'policy_changed',
            policyRevision: page.policyRevision
          });
          return;
        }
        if (page.events.length === 0 && resync === undefined) {
          cursor = page.cursor;
          return;
        }
        if (resync !== undefined) {
          lastHead = undefined;
          invalidatePreviews();
          emit(
            { kind: 'resync_required', reason: resync, policyRevision: page.policyRevision },
            page.cursor
          );
          cursor = page.cursor;
          return;
        }
        // D14 final disclosure seam: the page and the re-derived membership
        // were awaited above, so the permission is checked again here — a
        // revoke that landed after the poll-entry check must still fence this
        // emit. Authoritative data is not erased: the cursor keeps advancing
        // and only the disclosure stops, with one resync notice.
        const seamDenied = await applicationDenied(request, { tenantId: scope.tenantId, userId }, [
          'sessions.read'
        ]);
        if (seamDenied) {
          applicationClosed = true;
          invalidatePreviews();
          emit({
            kind: 'resync_required',
            reason: 'policy_changed',
            policyRevision: page.policyRevision
          });
          cursor = page.cursor;
          return;
        }
        if (page.events.length > 0)
          await disclose(() => emit({ kind: 'events', page }, page.cursor));
        // The reader advances over hidden facts too; retain that progress even
        // when there is no visible envelope to send.
        const advanced = page.cursor !== cursor;
        cursor = page.cursor;
        if (page.events.length < 100 || !advanced) return;
      }
      // A full batch may leave a backlog; continue next beat even if the head is unchanged.
      lastHead = undefined;
    };

    // Each batch is disclosed synchronously under one current membership, application and
    // credential check. Individual frame visibility, indices and wire envelopes are preserved.
    const previewBatchSize = 32;
    let previewRunning: Promise<void> | undefined;
    let lastPreviewFlush = -Infinity;
    const schedulePreviews = () => {
      if (previewRunning || closed || !pendingPreviews.size) return;
      // Drain full batches without a fixed throughput ceiling on fast streams.
      if (pendingPreviews.size >= previewBatchSize) {
        void startPreviewBatch();
        return;
      }
      if (previewTimer) return;
      previewTimer = setTimeout(
        () => void startPreviewBatch(),
        Math.max(0, 60 - (performance.now() - lastPreviewFlush))
      );
    };
    const startPreviewBatch = () => {
      if (previewRunning) return previewRunning;
      clearTimeout(previewTimer);
      previewTimer = undefined;
      previewRunning = Promise.resolve()
        .then(drainPreviews)
        .finally(() => {
          previewRunning = undefined;
          schedulePreviews();
        });
      return previewRunning;
    };
    const flushRunPreviews = async () => {
      // Committed items replace their previews. Wait only for the backlog at this page,
      // so a continuously growing stream cannot starve durable events.
      const queued = pendingPreviews.size;
      if (previewRunning) await previewRunning;
      for (let n = 0; n < queued && (previewRunning || pendingPreviews.size); n += previewBatchSize)
        await startPreviewBatch();
    };
    const drainPreviews = async () => {
      lastPreviewFlush = performance.now();
      const generation = previewGeneration;
      const position = access;
      try {
        const frames: SessionPreviewFrame[] = [];
        for (const [key, entry] of pendingPreviews) {
          pendingPreviews.delete(key);
          previewBytes -= entry.bytes;
          frames.push(entry.frame);
          if (frames.length === previewBatchSize) break;
        }
        const runVisibility = new Map<string, boolean>();
        const visible: SessionPreviewFrame[] = [];
        for (const frame of frames) {
          if (closed || generation !== previewGeneration) return;
          const allowed = options.previewVisible
            ? await deadline(
                options.previewVisible(scope, sessionId, frame, position, runVisibility)
              )
            : position.historyFromInputSeq === 0 && position.audience === 'owner';
          if (allowed) visible.push(frame);
        }
        if (!visible.length || closed || generation !== previewGeneration) return;
        const confirmed = await accessFor(scope, userId, sessionId);
        if (!('ok' in confirmed)) return close();
        if (
          position.audience !== confirmed.access.audience ||
          position.historyFromInputSeq !== confirmed.access.historyFromInputSeq
        )
          return;
        const denied = await applicationDenied(request, { tenantId: scope.tenantId, userId }, [
          'sessions.read'
        ]);
        if (!denied)
          await disclose(() => {
            if (generation !== previewGeneration || applicationClosed) return;
            for (const frame of visible) emit({ kind: 'preview', frame });
          });
      } catch {
        close();
      }
    };
    unsubscribe = hub.subscribeWithMessageRecovery(sessionId, (frame) => {
      if (closed || applicationClosed) return;
      previewActiveUntil = Date.now() + 5_000;
      const key = JSON.stringify([
        frame.itemId,
        frame.attemptId,
        frame.streamEpoch,
        frame.chunkIndex
      ]);
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      previewBytes += bytes - (pendingPreviews.get(key)?.bytes ?? 0);
      pendingPreviews.set(key, { frame, bytes });
      // Deltas are incremental: replacing a queued frame loses text. Keep each
      // chunk until checked; bound the queue and reconnect on overload so the
      // durable snapshot can repair genuinely missed previews.
      if (pendingPreviews.size > 512 || previewBytes > 256 * 1024) {
        close();
        return;
      }
      schedulePreviews();
    });

    streams.add(close);
    reply.raw.on('close', close);
    let pollPending = false;
    const schedulePoll = () => {
      if (closed || pollPending) return;
      pollPending = true;
      enqueue(async () => {
        try {
          await poll();
        } finally {
          pollPending = false;
        }
      });
    };
    schedulePoll();
    pollTimer = setInterval(schedulePoll, pollIntervalMs);
    let heartbeatPending = false;
    heartbeatTimer = setInterval(() => {
      if (closed || heartbeatPending) return;
      heartbeatPending = true;
      enqueue(async () => {
        emit({ kind: 'heartbeat', at: new Date().toISOString() });
        heartbeatPending = false;
      });
    }, heartbeatMs);
    return reply;
  };
}

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('session_stream_deadline')), 5000);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
