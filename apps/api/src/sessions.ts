import { isGraphAgentSpec } from '@keeco/agent-platform';
import { sessionSubmissionRequestSchema } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { StandardPluginError } from '@keeco/plugin-platform';
import { sessionCommandDefinitions } from '@keeco/plugins/composition/session-commands';
import {
  contentVisible,
  readingPositionOf,
  roleAllows,
  SessionError,
  SessionService,
  type ReadingPosition,
  type SessionAction,
  type SessionActorRef,
  type SessionAdmissionStore,
  type SessionContextService,
  type SessionMemberRole,
  type SessionRecord,
  type SessionStore,
  type SessionTitles
} from '@keeco/session';
import {
  SessionControlRefusal,
  sessionInputRoutes,
  sessionManagementRoutes,
  prepareSessionSubmission,
  sessionDetailRoute,
  sessionAccess,
  type SessionDetailContext
} from '@keeco/session';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import { requestOwner } from './host.js';
import { managementRequestContext } from './management-credentials.js';
import {
  sessionApplicationFailureOf,
  sessionApplicationFor,
  type SessionApplicationGuard,
  type SessionApplicationPermission
} from './session-application-policy.js';

/**
 * 统一 Session HTTP 入口（US03, contract §4 / UX §12）。
 *
 * One neutral session surface: draft → submit → control, plus read
 * projections. The routes stay thin (validate → map errors → call the
 * service); every execution fact is written by the run ledger through the
 * injected port, never by this module. Idempotency is server-issued tokens
 * only — the client never invents business ids.
 *
 * These register under /api/v1/* with no self/center prefixes; data scoping
 * comes from the authenticated principal.
 */

/**
 * E-CEIL (A02 slice 34): trusted authority facts for the actor's ceiling.
 * When provided, actorOf builds the ceiling from the identity domain's typed
 * facts — tenant derived from the subject's active owner user, the offline
 * hard deadline carried for cache-bound device subjects — instead of the
 * hand-assembled { tenantId, workspaceId } shape; a typed refusal
 * fail-closes the request as 403 with the refusal code. Sync by design: the
 * host resolves the facts per request in its own async preHandler (the
 * identity port is async) and hands them over here.
 */
export interface SessionAuthorityCeilingProvider {
  readonly factsOf: (
    request: FastifyRequest
  ) =>
    | { ok: true; facts: import('@keeco/identity').AuthorityCeilingFacts }
    | { ok: false; code: string; message: string };
}

export interface SessionRouteOptions {
  pendingOperations?: Pick<
    import('@keeco/plugin-platform').LocalRunLedger,
    'listOperationReviews' | 'resolvePendingOperation'
  >;
  senderDevice?: import('@keeco/session').SessionSenderDeviceLookup;
  /** Trusted transport evidence; never sourced from an HTTP header or body. */
  requestEvidence?: (request: FastifyRequest) => {
    peerAccess?: import('@keeco/session').SessionPeerBinding;
    accountAuthentication?: import('@keeco/identity').ResourceAuthentication;
  };
  agentDraftAuthoring?: {
    service: import('@keeco/agent-platform').AgentAuthoringService;
    canManage: (actor: { tenantId: string; userId: string }) => Promise<boolean>;
  };
  automationSessions?: import('@keeco/automation').AutomationSessionLookup;
  nativeSources?: Pick<
    import('@keeco/plugins/composition/libraries/external-protocol').NativeAgentCatalogLinks,
    'sources' | 'history'
  >;
  projects?: import('@keeco/session').ProjectRepository;
  context?: SessionContextService;
  commandPlugins?: import('./session-command-plugins.js').SessionCommandPlugins;
  compactAutomatically?: ReturnType<
    typeof import('./session-context-compaction.js').createRequestedSessionCompaction
  >;
  /** Title writer that announces renames to other readers; absent = silent store rename. */
  titles?: SessionTitles;
  service: SessionService;
  store: SessionStore;
  admission: SessionAdmissionStore;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  workspaceId: string;
  /**
   * E-CEIL: the identity domain as the single authority for ceiling facts.
   * Absent ⇒ the historical hand-built shape (the cloud PG host has no
   * SQLite-twin source; it flips the same way once one exists).
   */
  authorityCeiling?: SessionAuthorityCeilingProvider;
  /**
   * Current Sessions application authorization (task-8 §4). The guard is
   * populated only where the composition actually integrated the Sessions
   * application policy; its principal always comes from resolveActor. Absent ⇒
   * this host keeps the original Session authority only (staged composition;
   * stop/withdraw stay possible either way).
   */
  application?: SessionApplicationGuard;
  applicationForRequest?: (request: FastifyRequest) => SessionApplicationGuard;
}

/**
 * Adapt SessionService's execution port onto the existing AgentRunService
 * ledger — moved to @keeco/execution-plane (US11) so the API and the
 * execution worker compose the SAME adapter. Re-exported here for the
 * existing import sites; new code imports it from the package.
 */
export { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';

interface RouteFailure {
  status: number;
  code: string;
  message: string;
  controlRevision?: number;
}

export function registerSessionRoutes(app: FastifyInstance, options: SessionRouteOptions): void {
  const { service, store, admission, resolveActor, workspaceId } = options;
  app.get('/api/v1/session-commands/standard', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return;
    const principal = resolveActor(request)!;
    return {
      commands:
        (await options.commandPlugins?.list({
          tenantId: principal.tenantId,
          subjectId: principal.userId,
          subjectKind: 'user'
        })) ?? [],
      reservedCommands: sessionCommandDefinitions.map((d) => d.command)
    };
  });

  const actorOf = (request: FastifyRequest): SessionActorRef | RouteFailure | null => {
    const principal = resolveActor(request);
    if (!principal) return null;
    // E-CEIL: typed facts from the identity domain replace the hand-built
    // shape; a typed refusal fail-closes here (sent by requireActor).
    if (options.authorityCeiling) {
      const resolved = options.authorityCeiling.factsOf(request);
      if (!resolved.ok) {
        return { status: 403, code: resolved.code, message: resolved.message };
      }
      return {
        type: 'human',
        id: principal.userId,
        ...(request.sessionPrincipal?.user.displayName
          ? { displayName: request.sessionPrincipal.user.displayName }
          : {}),
        authorityCeiling: {
          ...resolved.facts,
          ...options.requestEvidence?.(request),
          ...(request.sessionPrincipal?.accountAuthentication
            ? { accountAuthentication: request.sessionPrincipal.accountAuthentication }
            : {})
        }
      };
    }
    return {
      type: 'human',
      id: principal.userId,
      ...(request.sessionPrincipal?.user.displayName
        ? { displayName: request.sessionPrincipal.user.displayName }
        : {}),
      authorityCeiling: {
        tenantId: principal.tenantId,
        workspaceId,
        ...options.requestEvidence?.(request),
        ...(request.sessionPrincipal?.accountAuthentication
          ? { accountAuthentication: request.sessionPrincipal.accountAuthentication }
          : {})
      }
    };
  };

  const sendError = (request: FastifyRequest, reply: FastifyReply, failure: RouteFailure) => {
    return reply.code(failure.status).send({
      error: {
        code: failure.code,
        message: failure.message,
        requestId: request.id,
        ...(failure.code === 'control_revision_conflict' && failure.controlRevision !== undefined
          ? { controlRevision: failure.controlRevision }
          : {})
      }
    });
  };

  const requireActor = (
    request: FastifyRequest,
    reply: FastifyReply
  ): SessionActorRef | RouteFailure => {
    const actor = actorOf(request);
    if (!actor) {
      reply.code(401).send({
        error: {
          code: 'AUTHENTICATION_REQUIRED',
          message: '需要登录后使用会话。',
          requestId: request.id
        }
      });
      return {
        status: 401,
        code: 'AUTHENTICATION_REQUIRED',
        message: 'authentication required'
      };
    }
    // A typed ceiling refusal (E-CEIL) is the actor failing closed — surface
    // it exactly like any other route failure, never a silent fallback to the
    // untrusted hand-built shape.
    if ('status' in actor) {
      sendError(request, reply, actor);
      return actor;
    }
    return actor;
  };

  const tenantOf = (actor: SessionActorRef): string =>
    (actor.authorityCeiling as { tenantId?: string }).tenantId ?? '';

  // ---- Current Sessions application authorization (task-8 §4) -----------------------
  // applicationCheck is the upfront and the final complete-projection check
  // (re-reads the live policy after the route's awaits); applicationWrap nests
  // a mutation under the policy guards so a revoke during the awaited work
  // still fences the commit.
  const applicationCheck = async (
    request: FastifyRequest,
    permissions: readonly SessionApplicationPermission[]
  ): Promise<RouteFailure | undefined> => {
    const principal = resolveActor(request);
    if (!principal)
      return {
        status: 403,
        code: 'session_application_principal_required',
        message: '会话权限主体缺失。'
      };
    try {
      await sessionApplicationFor(options, request).withPermissions(principal, permissions, () =>
        Promise.resolve()
      );
    } catch (error) {
      const failure = sessionApplicationFailureOf(error);
      if (failure) return failure;
      throw error;
    }
    return undefined;
  };
  const applicationWrap = <T>(
    request: FastifyRequest,
    permissions: readonly SessionApplicationPermission[],
    task: () => Promise<T>
  ): Promise<T> => {
    const principal = resolveActor(request);
    if (!principal) return Promise.reject(new Error('session_application_principal_required'));
    return sessionApplicationFor(options, request).withPermissions(principal, permissions, task);
  };

  /** Membership check for read access (contract §6: no membership, no read). */
  const readRole = async (
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string
  ): Promise<{ ok: true; role: SessionMemberRole } | RouteFailure> => {
    const result = await sessionAccess(
      { tenantId: scope.tenantId, workspaceId, actor, store },
      sessionId
    );
    return result.ok
      ? { ok: true, role: result.role }
      : { status: result.status, code: result.code, message: result.message };
  };

  const requireRole = async (
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    action: SessionAction
  ): Promise<{ ok: true } | RouteFailure> => {
    const probed = await readRole(scope, actor, sessionId);
    if (!('ok' in probed)) return probed;
    if (!roleAllows(probed.role, action)) {
      return { status: 403, code: 'permission_denied', message: '当前角色无权执行该操作。' };
    }
    return { ok: true };
  };

  /**
   * What a fork carries from its source. Later members with a restricted
   * history window never see the inherited conversation (same rule as the
   * model context), and the source is named only to readers of the source.
   */
  const forkOriginOf = async (
    scope: { tenantId: string },
    actor: SessionActorRef,
    session: SessionRecord,
    position: ReadingPosition
  ) => {
    const origin = session.forkOrigin;
    if (!origin) return null;
    const source = await store.getSession(scope, origin.sourceSessionId);
    const sourceReadable =
      !!source &&
      source.lifecycle !== 'tombstoned' &&
      !!readingPositionOf(
        source,
        await store.listMemberships(scope, source.id),
        actor.type,
        actor.id
      );
    const inherited = contentVisible(position, 'members', 1) ? origin.context : [];
    return {
      sourceSessionId: sourceReadable ? origin.sourceSessionId : null,
      sourceTitle: sourceReadable && source ? source.title : null,
      throughSeq: origin.throughSeq,
      messages: inherited
        .filter((section) => section.role === 'input' || section.role === 'agent')
        .map((section) => ({ role: section.role, text: section.text }))
    };
  };

  // ---- T1 entry: drafts and submission recovery -----------------------------------

  app.post('/api/v1/sessions/:sessionId/context/compact/automatic', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return;
    const principal = resolveActor(request)!;
    const { sessionId } = request.params as { sessionId: string };
    const role = await requireRole(
      { tenantId: principal.tenantId },
      actor,
      sessionId,
      'member.manage'
    );
    if (!('ok' in role)) return sendError(request, reply, role);
    const denied = await applicationCheck(request, ['sessions.read', 'sessions.send']);
    if (denied) return sendError(request, reply, denied);
    const parsed = z
      .strictObject({ modelId: z.string().trim().min(1).max(300) })
      .safeParse(request.body);
    if (!parsed.success)
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '请选择用于压缩的模型。'
      });
    if (!options.compactAutomatically)
      return sendError(request, reply, {
        status: 503,
        code: 'compaction_unavailable',
        message: '模型压缩服务暂不可用，原始记录已保留。'
      });
    const controller = new AbortController();
    const disconnect = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    reply.raw.once('close', disconnect);
    const compactPlugin = options.compactAutomatically;
    try {
      if (!options.commandPlugins)
        throw new StandardPluginError('unauthorized', 'session_command_unavailable');
      // The compactor owns short source/dispatch/persistence guards. Keeping a
      // route predicate active across inference would also fence settlement.
      return await options.commandPlugins.execute(
        'compact',
        { ...principal, sessionId, modelId: parsed.data.modelId, signal: controller.signal },
        { compact: compactPlugin }
      );
    } catch (error) {
      const application = sessionApplicationFailureOf(error);
      if (application) return sendError(request, reply, application);
      if (error instanceof StandardPluginError)
        return sendError(request, reply, {
          status: 409,
          code: 'session_command_unavailable',
          message: '压缩指令已停用或不可用，请在插件管理中检查状态。'
        });
      if (error instanceof SessionError)
        return sendError(request, reply, {
          status: error.code === 'permission_denied' ? 403 : 409,
          code: error.code,
          message: error.message
        });
      request.log.warn({ err: error, sessionId }, 'session_context.compaction_failed');
      if (error instanceof Error && error.message === 'session_maintenance_source_denied')
        return sendError(request, reply, {
          status: 403,
          code: 'session_maintenance_source_denied',
          message:
            '当前无法验证全部历史工具结果的读取权限。请核对原资源的访问授权后重试。原始会话已保留。'
        });
      if (error instanceof Error && error.message === 'session_compaction_history_too_large')
        return sendError(request, reply, {
          status: 409,
          code: 'session_compaction_history_too_large',
          message: '会话历史超过一次压缩可处理的上限。原始会话已保留，可以在新会话中继续。'
        });
      return sendError(request, reply, {
        status: 502,
        code: 'compaction_failed',
        message: '模型未能完成压缩，原始记录已保留。请检查模型是否可用后重试。'
      });
    } finally {
      reply.raw.off('close', disconnect);
    }
  });

  if (options.context)
    app.post('/api/v1/sessions/:sessionId/context/compact', async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return;
      const principal = resolveActor(request)!;
      const scope = { tenantId: principal.tenantId };
      const { sessionId } = request.params as { sessionId: string };
      const role = await requireRole(scope, actor, sessionId, 'member.manage');
      if (!('ok' in role)) return sendError(request, reply, role);
      const denied = await applicationCheck(request, ['sessions.read', 'sessions.send']);
      if (denied) return sendError(request, reply, denied);
      const parsed = z
        .strictObject({
          throughSeq: z.number().int().nonnegative(),
          summaryText: z.string().trim().min(1).max(20_000)
        })
        .safeParse(request.body);
      if (!parsed.success)
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '摘要参数无效。'
        });
      if (await admission.liveRootRun(scope, sessionId))
        return sendError(request, reply, {
          status: 409,
          code: 'session_busy',
          message: '请等待当前任务结束后再保存摘要。'
        });
      try {
        return reply.send(
          await applicationWrap(request, ['sessions.read', 'sessions.send'], () =>
            options.context!.compact(scope, sessionId, {
              ...parsed.data,
              actor,
              now: new Date()
            })
          )
        );
      } catch (error) {
        const application = sessionApplicationFailureOf(error);
        if (application) return sendError(request, reply, application);
        if (error instanceof SessionError)
          return sendError(request, reply, {
            status: error.code === 'permission_denied' ? 403 : 409,
            code: error.code,
            message: error.message
          });
        if (error instanceof Error && error.message.includes('outside the event log'))
          return sendError(request, reply, {
            status: 400,
            code: 'invalid_request',
            message: '摘要范围已失效，请刷新。'
          });
        throw error;
      }
    });

  mountHostRoutes(app, sessionInputRoutes, {
    context(request) {
      const actor = actorOf(request);
      if (!actor) throw new RouteError(401, 'AUTHENTICATION_REQUIRED', '需要登录后使用会话。');
      if ('status' in actor) throw new RouteError(actor.status, actor.code, actor.message);
      return {
        tenantId: tenantOf(actor),
        actor: {
          ...actor,
          authorityCeiling: {
            ...(actor.authorityCeiling as object),
            ...options.requestEvidence?.(request)
          }
        },
        service,
        async recover(command) {
          const denied = await applicationCheck(request, ['sessions.read']);
          if (denied) throw new RouteError(denied.status, denied.code, denied.message);
          return applicationWrap(request, ['sessions.read'], () =>
            admission.recoverConversation(command)
          );
        },
        async sending(task) {
          const denied = await applicationCheck(request, ['sessions.send']);
          if (denied) throw new RouteError(denied.status, denied.code, denied.message);
          return applicationWrap(request, ['sessions.send'], task);
        }
      };
    },
    invalid: () => new RouteError(400, 'invalid_request', '请求不合法。'),
    failure(error) {
      const application = sessionApplicationFailureOf(error);
      if (!application) throw error;
      return new RouteError(application.status, application.code, application.message);
    },
    refusal: (error, request) => ({
      error: {
        code: error.code,
        message: error.message,
        requestId: request.id,
        ...(error instanceof SessionControlRefusal &&
        error.code === 'control_revision_conflict' &&
        error.controlRevision !== undefined
          ? { controlRevision: error.controlRevision }
          : {})
      }
    })
  });

  const authoring = options.agentDraftAuthoring;
  if (authoring) {
    const targetActor = async (request: FastifyRequest) => {
      const actor = resolveActor(request);
      const scope = managementRequestContext.getStore()?.scope;
      return actor &&
        scope?.tenantId === actor.tenantId &&
        scope.userId === actor.userId &&
        (await authoring.canManage(actor))
        ? actor
        : null;
    };
    const targetQuery = z.object({ agentId: z.uuidv7() });
    const open = z.strictObject({
      expectedVersion: z.number().int().positive(),
      commandKey: z.string().min(8).max(200)
    });
    app.post('/api/v1/agents/draft/conversations', async (request, reply) => {
      const actor = await targetActor(request);
      if (!actor)
        return sendError(request, reply, {
          status: 403,
          code: 'agent_authoring_forbidden',
          message: '需要当前企业的智能体管理权限。'
        });
      const query = targetQuery.safeParse(request.query),
        body = open.safeParse(request.body);
      if (!query.success || !body.success)
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '草稿目标无效。'
        });
      const denied = await applicationCheck(request, ['sessions.create']);
      if (denied) return sendError(request, reply, denied);
      try {
        const agent = await authoring.service.getAgent(actor.tenantId, query.data.agentId);
        const draft = await authoring.service.getDraft(actor.tenantId, agent.id);
        if (body.data.expectedVersion !== draft.version)
          return sendError(request, reply, {
            status: 409,
            code: 'agent_draft_changed',
            message: '草稿已更新，请重新打开后核对。'
          });
        const session = await applicationWrap(request, ['sessions.create'], () =>
          store.createSession({
            sessionId: newEntityId(),
            tenantId: actor.tenantId,
            workspaceId,
            ownerType: 'human',
            ownerId: actor.userId,
            title: '优化' + agent.name,
            now: new Date(),
            management: {
              commandKey: 'agent-draft:' + body.data.commandKey,
              agentDraftTarget: { agentId: agent.id, version: draft.version }
            }
          })
        );
        return reply.code(201).send({ sessionId: session.id });
      } catch (error) {
        const failure = sessionApplicationFailureOf(error);
        if (failure) return sendError(request, reply, failure);
        if (
          error instanceof Error &&
          'code' in error &&
          ['agent_not_found', 'agent_draft_not_found'].includes(String(error.code))
        )
          return sendError(request, reply, {
            status: 404,
            code: 'agent_draft_not_found',
            message: '未找到此草稿。'
          });
        if (
          error instanceof Error &&
          ['agent_draft_changed', 'session_creation_conflict'].includes(error.message)
        )
          return sendError(request, reply, {
            status: 409,
            code: error.message,
            message: '草稿或交接内容已更新，请重新核对。'
          });
        throw error;
      }
    });
    app.post('/api/v1/agents/draft/conversations/apply', async (request, reply) => {
      const actor = await targetActor(request);
      if (!actor)
        return sendError(request, reply, {
          status: 403,
          code: 'agent_authoring_forbidden',
          message: '需要当前企业的智能体管理权限。'
        });
      const query = targetQuery.safeParse(request.query);
      const parsed = z
        .strictObject({
          sessionId: z.uuidv7(),
          expectedVersion: z.number().int().positive(),
          prompt: z.string().trim().min(1).max(8000)
        })
        .safeParse(request.body);
      if (!query.success || !parsed.success)
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '草稿变更无效。'
        });
      const session = await store.getSession({ tenantId: actor.tenantId }, parsed.data.sessionId);
      const target = session?.agentDraftTarget;
      if (
        !session ||
        session.ownerId !== actor.userId ||
        session.lifecycle !== 'open' ||
        !target ||
        target.agentId !== query.data.agentId
      )
        return sendError(request, reply, {
          status: 403,
          code: 'agent_draft_target_mismatch',
          message: '此会话没有该草稿的写回目标。'
        });
      if (parsed.data.expectedVersion !== target.version)
        return sendError(request, reply, {
          status: 409,
          code: 'agent_draft_changed',
          message: '草稿修订不匹配，请重新核对。'
        });
      try {
        const original = await authoring.service.getDraft(actor.tenantId, target.agentId);
        if (original.version !== target.version)
          return sendError(request, reply, {
            status: 409,
            code: 'agent_draft_changed',
            message: '草稿已更新，未写入此次修改。'
          });
        const spec = structuredClone(original.spec);
        const prompt = parsed.data.prompt;
        if (isGraphAgentSpec(spec)) {
          const steps = spec.graph.nodes.filter((node) => node.kind === 'AgentStep');
          if (
            steps.length !== 1 ||
            !spec.graph.nodes.every((node) =>
              ['Start', 'AgentStep', 'Output', 'End'].includes(node.kind)
            )
          )
            return sendError(request, reply, {
              status: 422,
              code: 'agent_draft_shape_unavailable',
              message: '此草稿需要在编辑器中逐步修改。'
            });
          steps[0]!.config.agentStep.instructions = prompt;
        }
        spec.instructions.system = prompt;
        const draft = await authoring.service.updateDraft({
          tenantId: actor.tenantId,
          actor: actor.userId,
          agentId: target.agentId,
          expectedVersion: target.version,
          spec
        });
        return { agentId: draft.agentId, version: draft.version };
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'agent_version_conflict')
          return sendError(request, reply, {
            status: 409,
            code: 'agent_draft_changed',
            message: '草稿已更新，未写入此次修改。'
          });
        throw error;
      }
    });
  }

  mountHostRoutes<SessionDetailContext>(app, [...sessionManagementRoutes, sessionDetailRoute], {
    context(request) {
      const actor = actorOf(request);
      if (!actor) throw new RouteError(401, 'AUTHENTICATION_REQUIRED', '需要登录后使用会话。');
      if ('status' in actor) throw new RouteError(actor.status, actor.code, actor.message);
      const tenantId = tenantOf(actor);
      const peer = (
        actor.authorityCeiling as {
          peerAccess?: import('@keeco/session').SessionPeerBinding;
        }
      ).peerAccess;
      return {
        store,
        admission,
        service,
        workspaceId,
        actor,
        tenantId,
        ...(request.resourceActors ? { subjects: request.resourceActors } : {}),
        ...(options.projects ? { projects: options.projects } : {}),
        ...(options.titles ? { titles: options.titles } : {}),
        ...(options.automationSessions && (!peer || peer.grantId === peer.pairingId)
          ? { automationSessions: options.automationSessions }
          : {}),
        ...(options.nativeSources ? { nativeSources: options.nativeSources } : {}),
        forkOrigin: (session, position) => forkOriginOf({ tenantId }, actor, session, position),
        async withPermission(permission, task) {
          const check = async () => {
            const denied = await applicationCheck(request, [permission]);
            if (denied) throw new RouteError(denied.status, denied.code, denied.message);
          };
          await check();
          if (permission !== 'sessions.read') return applicationWrap(request, [permission], task);
          const result = await task();
          await check();
          return result;
        }
      };
    },
    invalid: () => new RouteError(400, 'invalid_request', '请求内容不合法。'),
    failure(error) {
      const application = sessionApplicationFailureOf(error);
      if (!application) throw error;
      return new RouteError(application.status, application.code, application.message);
    }
  });

  // ---- T1 submit: one send, idempotent by token ------------------------------------

  app.post('/api/v1/session-inputs', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const parsed = sessionSubmissionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '提交内容不合法。'
      });
    }
    const body = parsed.data;
    if (body.sessionId && options.agentDraftAuthoring) {
      const session = await store.getSession({ tenantId: tenantOf(actor) }, body.sessionId);
      if (session?.agentDraftTarget) {
        // Asking for advice uses the session owner's ordinary send and model grants.
        // Only the explicit apply operation exercises enterprise authoring authority.
        if (session.ownerId !== actor.id)
          return sendError(request, reply, {
            status: 403,
            code: 'agent_authoring_forbidden',
            message: '无权继续此草稿会话。'
          });
        if (
          body.agentId ||
          body.agentInstallationId ||
          body.agentDebug ||
          body.agents?.length ||
          body.externalAgent ||
          body.runtimeMode ||
          body.reviewedPlan ||
          body.plugins?.length ||
          body.connectors.length ||
          body.skills?.length ||
          body.knowledgeBaseIds?.length ||
          body.resourceReferences?.length ||
          body.documentReferences?.length ||
          body.attachmentVersionIds.length ||
          body.content ||
          /^\s*\//.test(body.text ?? '')
        )
          return sendError(request, reply, {
            status: 422,
            code: 'agent_draft_advice_only',
            message: '此会话仅生成草稿建议。请发送普通文本。'
          });
        body.executionOptions = { ...body.executionOptions, taskMode: 'ask' };
      }
    }
    // A first input without sessionId creates the persistent Session, so it
    // needs create in addition to send; inputs into an existing Session only
    // need send (D2).
    const denied = await applicationCheck(
      request,
      body.sessionId ? ['sessions.send'] : ['sessions.create', 'sessions.send']
    );
    if (denied) return sendError(request, reply, denied);
    if (body.sessionId && options.nativeSources) {
      const source = (
        await options.nativeSources.sources(
          { tenantId: tenantOf(actor), userId: actor.id },
          'session',
          [body.sessionId]
        )
      )[body.sessionId];
      if (
        source &&
        (!source.resumeSupported ||
          source.provider !== body.externalAgent ||
          !body.externalProjectGrantId)
      )
        return sendError(request, reply, {
          status: 409,
          code: 'native_session_resume_unavailable',
          message: source.resumeSupported
            ? '请使用原智能体，并先在 KeeCo 授权访问原项目目录。'
            : '此会话的原生续聊尚未接通 KeeCo 目录授权与审批，暂不能发送。'
        });
    }
    if (
      body.projectId &&
      body.externalAgent &&
      !body.externalProjectGrantId &&
      options.nativeSources
    ) {
      const source = (
        await options.nativeSources.sources(
          { tenantId: tenantOf(actor), userId: actor.id },
          'project',
          [body.projectId]
        )
      )[body.projectId];
      if (source)
        return sendError(request, reply, {
          status: 409,
          code: 'native_project_directory_required',
          message:
            '请先在 KeeCo 授权访问原项目目录。此智能体若尚未接通目录授权，则暂不能执行原项目任务。'
        });
    }
    const normalized = prepareSessionSubmission(body);
    if (normalized instanceof RouteError) return sendError(request, reply, normalized);
    type SubmitResult = Awaited<ReturnType<typeof service.submit>>;
    const sendReceipt = (result: Extract<SubmitResult, { ok: true }>) =>
      reply.code(result.disposition === 'scheduled' ? 202 : 200).send({
        status: 'accepted',
        commandReceiptId: result.inputId,
        sessionId: result.sessionId,
        inputId: result.inputId,
        inputSeq: result.inputSeq,
        disposition: result.disposition,
        eventCursor: result.cursor,
        ...(result.goalId ? { goalId: result.goalId } : {})
      });
    // onSend hooks can still be flushing when dispatch completes.
    let acknowledged = false;
    const acknowledgeScheduled = (result: Extract<SubmitResult, { ok: true }>) => {
      acknowledged = true;
      sendReceipt(result);
    };
    let result: SubmitResult;
    try {
      const senderDevice = await options.senderDevice?.(
        { tenantId: tenantOf(actor), userId: actor.id },
        actor.authorityCeiling
      );
      result = await service.submit(
        { tenantId: tenantOf(actor), workspaceId },
        senderDevice ? { ...actor, senderDevice } : actor,
        normalized,
        sessionApplicationFor(options, request),
        request.headers.prefer === 'respond-async' ? acknowledgeScheduled : undefined
      );
    } catch (error) {
      if (acknowledged) {
        request.log.error({ err: error }, 'Session dispatch failed after durable acknowledgement');
        return reply;
      }
      const application = sessionApplicationFailureOf(error);
      if (application) return sendError(request, reply, application);
      throw error;
    }
    if (acknowledged) return reply;
    if (!result.ok) return sendError(request, reply, result);
    return sendReceipt(result);
  });

  // ---- Read projections --------------------------------------------------------------

  // Historical URLs translate identity only. They never create a Session or
  // widen access, and a caller cannot discover another member's alias.
  app.get('/api/v1/session-aliases/:sourceKind/:sourceId', async (request, reply) => {
    // The legacy alias family sits under the same original authority-facts
    // resolver as the rest of the Session routes (local-entry preHandler was
    // extended to it 2026-11-01); the application check stays after actor
    // derivation like every other route.
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const denied = await applicationCheck(request, ['sessions.read']);
    if (denied) return sendError(request, reply, denied);
    const { sourceKind, sourceId } = request.params as { sourceKind: string; sourceId: string };
    if (!['collaboration', 'assistant'].includes(sourceKind) || !sourceId || sourceId.length > 128)
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_alias',
        message: '历史入口不合法。'
      });
    const tenantId = tenantOf(actor);
    const alias = await store.resolveAlias(
      tenantId,
      sourceKind as 'collaboration' | 'assistant',
      sourceId
    );
    if (!alias)
      return sendError(request, reply, {
        status: 404,
        code: 'session_not_found',
        message: '历史会话未迁移。'
      });
    const access = await readRole({ tenantId }, actor, alias.sessionId);
    if (!('ok' in access)) return sendError(request, reply, access);
    const revoked = await applicationCheck(request, ['sessions.read']);
    return revoked
      ? sendError(request, reply, revoked)
      : reply.send({ sessionId: alias.sessionId });
  });

  const pending = options.pendingOperations;
  if (pending) {
    const path = '/api/v1/sessions/:sessionId/pending-operations';
    const decision = z
      .strictObject({
        operationId: z.uuidv7(),
        decision: z.enum(['applied', 'not-applied', 'release']),
        evidence: z.string().trim().min(1).max(500),
        acknowledgeRisk: z.boolean().optional()
      })
      .refine((input) => input.decision === 'applied' || input.acknowledgeRisk === true);
    const access = async (request: FastifyRequest, reply: FastifyReply, write: boolean) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return;
      const accountId = requestOwner(request)?.id;
      if (!accountId) {
        sendError(request, reply, {
          status: 403,
          code: 'permission_denied',
          message: '无法核实当前账号。'
        });
        return;
      }
      const { sessionId } = request.params as { sessionId: string };
      const scope = { tenantId: tenantOf(actor) };
      const role = write
        ? await requireRole(scope, actor, sessionId, 'input.submit')
        : await readRole(scope, actor, sessionId);
      const denied =
        'ok' in role
          ? await applicationCheck(
              request,
              write ? ['sessions.read', 'sessions.send'] : ['sessions.read']
            )
          : role;
      if (denied) {
        sendError(request, reply, denied);
        return;
      }
      return { sessionId, accountId };
    };
    app.get(path, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const reader = await access(request, reply, false);
      if (!reader) return;
      const reviews = await pending.listOperationReviews(reader.sessionId, reader.accountId);
      if (!(await access(request, reply, false))) return;
      return reviews;
    });
    app.post(path + '/resolve', async (request, reply) => {
      const writer = await access(request, reply, true);
      if (!writer) return;
      const parsed = decision.safeParse(request.body);
      if (!parsed.success)
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '请填写核对依据，并确认相应风险。'
        });
      try {
        const { acknowledgeRisk, ...input } = parsed.data;
        const accepted = await applicationWrap(request, ['sessions.read', 'sessions.send'], () =>
          pending.resolvePendingOperation(writer.sessionId, writer.accountId, {
            ...input,
            ...(acknowledgeRisk ? { acknowledgeRisk } : {})
          })
        );
        return accepted
          ? { resolved: true }
          : sendError(request, reply, {
              status: 409,
              code: 'operation_unavailable',
              message: '当前无法处理这项操作，请刷新核对状态。'
            });
      } catch (error) {
        const denied = sessionApplicationFailureOf(error);
        if (denied) return sendError(request, reply, denied);
        throw error;
      }
    });
  }

  app.get('/api/v1/sessions/:sessionId/plan-review', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return;
    const denied = await applicationCheck(request, ['sessions.read']);
    if (denied) return sendError(request, reply, denied);
    reply.header('Cache-Control', 'private, no-store');
    const { sessionId } = request.params as { sessionId: string };
    const plan = await applicationWrap(request, ['sessions.read'], () =>
      service.planForReview({ tenantId: tenantOf(actor) }, actor, sessionId)
    );
    const revoked = await applicationCheck(request, ['sessions.read']);
    return revoked ? sendError(request, reply, revoked) : { plan };
  });

  // Immutable inherited messages use the same backwards page size as the timeline.
  app.get('/api/v1/sessions/:sessionId/fork-origin', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const denied = await applicationCheck(request, ['sessions.read']);
    if (denied) return sendError(request, reply, denied);
    const { sessionId } = request.params as { sessionId: string };
    const scope = { tenantId: tenantOf(actor) };
    const probed = await readRole(scope, actor, sessionId);
    if (!('ok' in probed)) return sendError(request, reply, probed);
    const session = (await store.getSession(scope, sessionId))!;
    const position = readingPositionOf(
      session,
      await store.listMemberships(scope, sessionId),
      actor.type,
      actor.id
    );
    const origin = position ? await forkOriginOf(scope, actor, session, position) : null;
    if (!origin)
      return sendError(request, reply, {
        status: 404,
        code: 'fork_origin_not_found',
        message: '该会话不是分支。'
      });
    const query = request.query as Record<string, string | undefined>;
    const limit = query['limit'] === undefined ? 40 : Number(query['limit']);
    const before = query['before'] === undefined ? origin.messages.length : Number(query['before']);
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      !Number.isSafeInteger(before) ||
      before < 0
    )
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '分页参数无效。'
      });
    const end = Math.min(before, origin.messages.length);
    const start = Math.max(0, end - limit);
    const deniedAfter = await applicationCheck(request, ['sessions.read']);
    if (deniedAfter) return sendError(request, reply, deniedAfter);
    return reply.send({
      ...origin,
      messages: origin.messages
        .slice(start, end)
        .map((message, index) => ({ ...message, index: start + index })),
      before: start,
      hasMore: start > 0,
      policyRevision: session.policyRevision
    });
  });
}
