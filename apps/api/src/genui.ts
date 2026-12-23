import { genuiRequestSchema, type GenuiService } from '@keeco/genui';
/** GenUI HTTP adapter. Historical surface URLs delegate to this sole owner. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { surfaceActionRequestSchema } from '@keeco/contracts';
import type { SessionActorRef } from '@keeco/session';

export interface GenuiRouteOptions {
  genui: GenuiService;
  workspaceId: string;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

interface RouteFailure {
  status: number;
  code: string;
  message: string;
}

export function registerGenuiRoutes(app: FastifyInstance, options: GenuiRouteOptions): void {
  const { genui: surfaces, workspaceId, resolveActor } = options;

  const actorOf = (request: FastifyRequest): SessionActorRef | null => {
    const principal = resolveActor(request);
    if (!principal) return null;
    return {
      type: 'human',
      id: principal.userId,
      authorityCeiling: {
        tenantId: principal.tenantId,
        workspaceId,
        ...(request.sessionPrincipal?.accountAuthentication
          ? { accountAuthentication: request.sessionPrincipal.accountAuthentication }
          : {})
      }
    };
  };

  const sendError = (request: FastifyRequest, reply: FastifyReply, failure: RouteFailure) => {
    reply.code(failure.status).send({
      error: { code: failure.code, message: failure.message, requestId: request.id }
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
      return { status: 401, code: 'AUTHENTICATION_REQUIRED', message: 'authentication required' };
    }
    return actor;
  };

  const tenantOf = (actor: SessionActorRef): string =>
    (actor.authorityCeiling as { tenantId?: string }).tenantId ?? '';

  app.get('/api/v1/genui/protocols', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    return { items: surfaces.list() };
  });
  app.post('/api/v1/genui/sessions/:sessionId/surfaces', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const parsed = genuiRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '交互界面参数不合法。'
      });
    const { sessionId } = request.params as { sessionId: string };
    try {
      const result = await surfaces.publish(
        { tenantId: tenantOf(actor) },
        actor,
        sessionId,
        surfaces.prepare(parsed.data)
      );
      if (result.outcome === 'refused')
        return sendError(request, reply, {
          status:
            result.code === 'permission_denied'
              ? 403
              : result.code === 'session_not_found'
                ? 404
                : 400,
          code: result.code,
          message: result.message
        });
      return reply.code(201).send({ surface: result.surface });
    } catch {
      return sendError(request, reply, {
        status: 400,
        code: 'genui_invalid_protocol',
        message: '协议不可用或参数不符合协议。'
      });
    }
  });
  // ---- Surfaces (GenUI) ---------------------------------------------------------------

  app.post('/api/v1/sessions/:sessionId/surfaces', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const body = request.body as {
      surfaceId?: unknown;
      rendererKey?: unknown;
      components?: unknown;
      sourceCallId?: unknown;
      actions?: unknown;
    };
    if (
      typeof body.rendererKey !== 'string' ||
      !Array.isArray(body.components) ||
      (body.surfaceId !== undefined && typeof body.surfaceId !== 'string') ||
      (body.sourceCallId !== undefined && typeof body.sourceCallId !== 'string') ||
      (body.actions !== undefined &&
        (!Array.isArray(body.actions) ||
          body.actions.some(
            (a) =>
              typeof a !== 'object' ||
              a === null ||
              typeof (a as { actionKey?: unknown }).actionKey !== 'string' ||
              typeof (a as { label?: unknown }).label !== 'string' ||
              typeof (a as { ttlMs?: unknown }).ttlMs !== 'number'
          )))
    ) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '界面发布请求不合法。'
      });
    }
    const result = await surfaces.publish({ tenantId: tenantOf(actor) }, actor, sessionId, {
      rendererKey: body.rendererKey,
      components: body.components as Parameters<typeof surfaces.publish>[3]['components'],
      ...(body.surfaceId !== undefined ? { surfaceId: body.surfaceId } : {}),
      ...(body.sourceCallId !== undefined ? { sourceCallId: body.sourceCallId } : {}),
      ...(body.actions !== undefined
        ? {
            actions: (body.actions as { actionKey: string; label: string; ttlMs: number }[]).map(
              (a) => ({ actionKey: a.actionKey, label: a.label, ttlMs: a.ttlMs })
            )
          }
        : {})
    });
    if (result.outcome === 'refused') {
      return sendError(request, reply, {
        status:
          result.code === 'session_not_found'
            ? 404
            : result.code === 'permission_denied'
              ? 403
              : 400,
        code: result.code,
        message: result.message
      });
    }
    return reply.code(201).send({ surface: result.surface });
  });

  for (const url of ['/api/v1/genui/surfaces/:surfaceId', '/api/v1/surfaces/:surfaceId'])
    app.get(url, async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { surfaceId } = request.params as { surfaceId: string };
      const surface = await surfaces.get({ tenantId: tenantOf(actor) }, actor, surfaceId);
      // Unknown AND forbidden answer identically: no existence oracle.
      if (!surface) {
        return sendError(request, reply, {
          status: 404,
          code: 'surface_not_found',
          message: '界面不存在。'
        });
      }
      return reply.send({ surface });
    });

  for (const url of [
    '/api/v1/genui/surfaces/:surfaceId/actions',
    '/api/v1/surfaces/:surfaceId/actions'
  ])
    app.post(url, async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { surfaceId } = request.params as { surfaceId: string };
      const parsed = surfaceActionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '动作请求不合法。'
        });
      }
      const result = await surfaces.act(
        { tenantId: tenantOf(actor) },
        actor,
        surfaceId,
        parsed.data
      );
      if (result.outcome === 'rejected') {
        return sendError(request, reply, {
          status: 403,
          code: 'action_rejected',
          message: '该动作未被准入或令牌已失效。'
        });
      }
      if (result.outcome === 'conflict') {
        // 409 保留: the draft stays client-side; the fresh revision travels back.
        return reply.code(409).send({
          error: {
            code: 'data_revision_conflict',
            message: '界面数据已更新，请基于最新版本重试。',
            requestId: request.id
          },
          dataRevision: result.dataRevision
        });
      }
      return reply.send({ result });
    });
}
