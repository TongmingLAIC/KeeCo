/**
 * US10 real ports for the session dynamic-content surfaces (US09 services):
 * whitelisted GenUI surfaces + one-token actions, resource relations and
 * validation snapshots, and immutable delivery manifests. Thin route
 * modules only validate → map errors → call the service; every fact and
 * permission decision stays in `@keeco/session`.
 *
 * Delivery `execute` reports `no_channel` until the composition root
 * registers production DeliveryChannels (US11 integration) — there is no
 * timer-based auto-success and no fake receipt here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SESSION_PROJECT_FILE_PREFIX,
  type SessionContentRelation,
  type SessionResourceRelation
} from '@keeco/contracts';
import type { SessionActorRef, SessionDelivery, SessionResources } from '@keeco/plugins/sessions';
import { z } from 'zod';
import { PeerSessionResourceContent } from './peer-session-resource-content.js';
import type { PeerSessionProjectFiles } from './peer-session-project-files.js';
import { projectApplicationFailureOf } from './project-application-policy.js';

export interface SessionSurfaceRouteOptions {
  resources: SessionResources;
  projectFiles?: PeerSessionProjectFiles;
  /** Absent when no artifact authority is configured: delivery routes are not registered. */
  delivery?: SessionDelivery;
  peerResourceRead?: {
    projectFiles?: PeerSessionProjectFiles;
    audience(): 'members' | 'editors' | undefined;
    withAccess?<T>(resourceId: string | undefined, read: () => Promise<T>): Promise<T>;
  };
  workspaceId: string;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  readOffice?: (request: {
    actor: { tenantId: string; userId: string };
    operation: 'inspect' | 'render';
    input: Record<string, unknown>;
    callId: string;
  }) => Promise<Record<string, unknown>>;
}

interface RouteFailure {
  status: number;
  code: string;
  message: string;
}

const RELATIONS: readonly SessionResourceRelation[] = [
  'message_reference',
  'working_set',
  'execution_read',
  'artifact_delivery'
];
const CONTENT_RELATIONS: readonly SessionContentRelation[] = [
  'corrects',
  'supersedes',
  'retracts',
  'dependsOn',
  'derivedFrom',
  'validatedAgainst'
];
const officeSnapshotRequest = z.strictObject({
  resourceId: z.string().min(1).max(200),
  versionRef: z.string().min(1).max(200),
  operation: z.enum(['inspect', 'render']),
  slideId: z.string().min(1).max(256).optional(),
  target: z
    .union([
      z.strictObject({
        sheetId: z.string().min(1).max(256),
        rowStart: z.number().int().min(1).max(1048576),
        columnStart: z.number().int().min(1).max(16384),
        rowCount: z.number().int().min(1).max(50),
        columnCount: z.number().int().min(1).max(20)
      }),
      z.strictObject({ blockId: z.string().min(1).max(256), imageId: z.string().min(1).max(256) })
    ])
    .optional()
});

export function registerSessionSurfaceRoutes(
  app: FastifyInstance,
  options: SessionSurfaceRouteOptions
): void {
  const { resources, delivery, workspaceId, resolveActor } = options;

  const peerContent = options.peerResourceRead && new PeerSessionResourceContent();
  const projectFiles = options.projectFiles ?? options.peerResourceRead?.projectFiles;
  const sourceOf = (resourceId: string) =>
    resourceId.startsWith(SESSION_PROJECT_FILE_PREFIX) ? projectFiles : resources;
  if (peerContent) app.addHook('onClose', async () => peerContent.clear());
  const withRead = <T>(resourceId: string | undefined, read: () => Promise<T>) =>
    options.peerResourceRead?.withAccess
      ? options.peerResourceRead.withAccess(resourceId, read)
      : read();
  type ResourceReader = SessionActorRef & { resourceAudience?: 'members' | 'editors' };
  const actorOf = (request: FastifyRequest): ResourceReader | null => {
    const principal = resolveActor(request);
    if (!principal) return null;
    const resourceAudience = options.peerResourceRead?.audience();
    return {
      ...(resourceAudience ? { resourceAudience } : {}),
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
  ): ResourceReader | RouteFailure => {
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

  // ---- Resource relations ----------------------------------------------------------------

  app.post('/api/v1/sessions/:sessionId/resource-links', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const body = request.body as {
      linkId?: unknown;
      relation?: unknown;
      resourceId?: unknown;
      versionRef?: unknown;
      sourceRef?: unknown;
      audience?: unknown;
    };
    if (
      typeof body.relation !== 'string' ||
      !RELATIONS.includes(body.relation as SessionResourceRelation) ||
      typeof body.resourceId !== 'string' ||
      typeof body.versionRef !== 'string' ||
      typeof body.sourceRef !== 'string' ||
      (body.audience !== undefined &&
        (typeof body.audience !== 'string' ||
          !['members', 'editors', 'owner'].includes(body.audience))) ||
      (body.linkId !== undefined && typeof body.linkId !== 'string')
    ) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '资源关系请求不合法。'
      });
    }
    const result = await resources.link({ tenantId: tenantOf(actor) }, actor, sessionId, {
      relation: body.relation as SessionResourceRelation,
      resourceId: body.resourceId,
      versionRef: body.versionRef,
      sourceRef: body.sourceRef,
      audience: (body.audience ?? 'members') as 'members' | 'editors' | 'owner',
      ...(body.linkId !== undefined ? { linkId: body.linkId } : {})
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
    return reply.code(result.outcome === 'linked' ? 201 : 200).send({ link: result.link });
  });

  app.get('/api/v1/sessions/:sessionId/resource-links', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as Record<string, string | undefined>;
    const filter: { relation?: SessionResourceRelation; activeOnly?: boolean } = {};
    if (query['relation'] !== undefined) {
      if (!RELATIONS.includes(query['relation'] as SessionResourceRelation)) {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '资源关系类型不合法。'
        });
      }
      filter.relation = query['relation'] as SessionResourceRelation;
    }
    if (query['activeOnly'] === '1' || query['activeOnly'] === 'true') filter.activeOnly = true;
    const result = await withRead(undefined, () =>
      resources.list({ tenantId: tenantOf(actor) }, actor, sessionId, filter)
    );
    if (!Array.isArray(result)) {
      return sendError(request, reply, {
        status: result.code === 'session_not_found' ? 404 : 403,
        code: result.code,
        message: result.message
      });
    }
    if (!projectFiles || filter.relation !== 'artifact_delivery' || !filter.activeOnly)
      return reply.send({ links: result });
    try {
      const projectLinks = await withRead(SESSION_PROJECT_FILE_PREFIX, () =>
        projectFiles.list({ tenantId: tenantOf(actor) }, actor, sessionId)
      );
      return reply
        .header('Cache-Control', 'private, no-store')
        .send({ links: [...result, ...projectLinks] });
    } catch (error) {
      const failure = projectApplicationFailureOf(error);
      const status = failure?.status ?? (error as { statusCode?: number })?.statusCode;
      if (status === 403 || status === 404) return reply.send({ links: result });
      if (status === 503)
        return sendError(request, reply, {
          status,
          code: 'project_files_unavailable',
          message: '项目文件暂时不可读取，请重试。'
        });
      throw error;
    }
  });

  app.get('/api/v1/sessions/:sessionId/resource-description', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as Record<string, unknown>;
    if (typeof query['resourceId'] !== 'string' || typeof query['versionRef'] !== 'string')
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '请选择固定资源版本。'
      });
    const resourceId = query['resourceId'],
      versionRef = query['versionRef'];
    const description = await withRead(resourceId, () =>
      Promise.resolve(
        sourceOf(resourceId)?.describe(
          { tenantId: tenantOf(actor) },
          actor,
          sessionId,
          resourceId,
          versionRef
        )
      )
    );
    if (!description)
      return sendError(request, reply, {
        status: 404,
        code: 'resource_not_found',
        message: '资源版本不存在或不可读。'
      });
    return reply.header('Cache-Control', 'private, no-store').send(description);
  });

  app.post('/api/v1/sessions/:sessionId/resource-office-view', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const parsed = officeSnapshotRequest.safeParse(request.body);
    if (!parsed.success)
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '请选择固定文件版本和阅读范围。'
      });
    const { sessionId } = request.params as { sessionId: string };
    const { resourceId, versionRef, operation, slideId, target } = parsed.data;
    const description = await resources.describe(
      { tenantId: tenantOf(actor) },
      actor,
      sessionId,
      resourceId,
      versionRef
    );
    if (
      !description?.documentId ||
      !description.documentVersion ||
      !/^sha256:[a-f0-9]{64}$/.test(description.digest)
    )
      return sendError(request, reply, {
        status: 404,
        code: 'resource_not_found',
        message: '所选文档版本不存在或不可读。'
      });
    if (!options.readOffice)
      return sendError(request, reply, {
        status: 503,
        code: 'office_unavailable',
        message: '文档预览暂不可用。'
      });
    const imageTarget = target && 'imageId' in target;
    if (
      (operation === 'inspect' && (slideId || imageTarget)) ||
      (operation === 'render' && target && !imageTarget)
    )
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '阅读范围与操作不匹配。'
      });
    try {
      const view = await options.readOffice({
        actor: { tenantId: tenantOf(actor), userId: actor.id },
        operation,
        callId: `snapshot:${request.id}`,
        input: {
          documentId: description.documentId,
          targetVersion: description.documentVersion,
          ...(target ? { target } : {}),
          ...(slideId ? { slideId } : {})
        }
      });
      if (
        view['documentId'] !== description.documentId ||
        view['version'] !== description.documentVersion ||
        `sha256:${String(view['digest'])}` !== description.digest
      )
        throw new Error('snapshot_revision_mismatch');
      return reply.header('Cache-Control', 'private, no-store').send(view);
    } catch {
      return sendError(request, reply, {
        status: 503,
        code: 'snapshot_unavailable',
        message: '暂时无法读取所选文件版本，请重试。'
      });
    }
  });

  // Binary attachment download: bytes stay untouched by the response
  // compression registered in app-core.
  app.get(
    '/api/v1/sessions/:sessionId/resource-content',
    { compress: false },
    async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId } = request.params as { sessionId: string };
      const query = request.query as Record<string, unknown>;
      if (typeof query['resourceId'] !== 'string' || typeof query['versionRef'] !== 'string')
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '请选择固定资源版本。'
        });
      const resourceId = query['resourceId'],
        versionRef = query['versionRef'];
      const args: Parameters<SessionResources['read']> = [
        { tenantId: tenantOf(actor) },
        actor,
        sessionId,
        resourceId,
        versionRef
      ];
      if (peerContent) {
        const source = sourceOf(resourceId);
        const chunk =
          source &&
          (await withRead(resourceId, () => peerContent.read(source, args, query['offset'])));
        if (!chunk)
          return sendError(request, reply, {
            status: 404,
            code: 'resource_not_found',
            message: '资源版本不存在或不可读。'
          });
        return reply.header('Cache-Control', 'private, no-store').send(chunk);
      }
      const content = await sourceOf(resourceId)?.read(...args);
      if (!content)
        return sendError(request, reply, {
          status: 404,
          code: 'resource_not_found',
          message: '资源版本不存在或不可读。'
        });
      return reply
        .header('Content-Type', content.mediaType ?? 'application/octet-stream')
        .header(
          'Content-Disposition',
          content.name
            ? `attachment; filename*=UTF-8''${encodeURIComponent(content.name)}`
            : 'attachment'
        )
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Content-Digest', content.digest)
        .send(Buffer.from(content.bytes));
    }
  );

  app.delete('/api/v1/sessions/:sessionId/resource-links/:linkId', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId, linkId } = request.params as { sessionId: string; linkId: string };
    const result = await resources.unlink({ tenantId: tenantOf(actor) }, actor, sessionId, linkId);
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
    return reply.code(204).send();
  });

  app.post('/api/v1/sessions/:sessionId/content-relations', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const body = request.body as {
      relation?: unknown;
      fromContentRef?: unknown;
      toContentRef?: unknown;
      reason?: unknown;
    };
    if (
      typeof body.relation !== 'string' ||
      !CONTENT_RELATIONS.includes(body.relation as SessionContentRelation) ||
      typeof body.fromContentRef !== 'string' ||
      typeof body.toContentRef !== 'string' ||
      (body.reason !== undefined && typeof body.reason !== 'string')
    ) {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '内容关系请求不合法。'
      });
    }
    const result = await resources.relate({ tenantId: tenantOf(actor) }, actor, sessionId, {
      relation: body.relation as SessionContentRelation,
      fromContentRef: body.fromContentRef,
      toContentRef: body.toContentRef,
      createdBy: `human:${actor.id}`,
      ...(body.reason !== undefined ? { reason: body.reason } : {})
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
    return reply.code(201).send({ staled: result.staled });
  });

  app.get('/api/v1/sessions/:sessionId/validations', async (request, reply) => {
    const actor = requireActor(request, reply);
    if ('status' in actor) return reply;
    const { sessionId } = request.params as { sessionId: string };
    const query = request.query as Record<string, string | undefined>;
    if (typeof query['resourceId'] !== 'string' || typeof query['versionRef'] !== 'string') {
      return sendError(request, reply, {
        status: 400,
        code: 'invalid_request',
        message: '缺少资源版本参数。'
      });
    }
    const listed = await resources.list({ tenantId: tenantOf(actor) }, actor, sessionId, {
      activeOnly: true
    });
    if (!Array.isArray(listed)) {
      return sendError(request, reply, {
        status: listed.code === 'session_not_found' ? 404 : 403,
        code: listed.code,
        message: listed.message
      });
    }
    if (
      !listed.some(
        (link) => link.resourceId === query['resourceId'] && link.versionRef === query['versionRef']
      )
    ) {
      return sendError(request, reply, {
        status: 404,
        code: 'resource_not_found',
        message: '资源版本不存在。'
      });
    }
    const validation = await resources.validation(
      { tenantId: tenantOf(actor) },
      sessionId,
      query['resourceId'],
      query['versionRef']
    );
    return reply.send({ validation });
  });

  // ---- Delivery manifests ------------------------------------------------------------------

  if (delivery) {
    app.post('/api/v1/sessions/:sessionId/delivery-manifests', async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { sessionId } = request.params as { sessionId: string };
      const body = request.body as {
        manifestId?: unknown;
        items?: unknown;
        targets?: unknown;
      };
      const items = Array.isArray(body.items) ? body.items : null;
      const targets = Array.isArray(body.targets) ? body.targets : null;
      if (
        !items ||
        !targets ||
        (body.manifestId !== undefined && typeof body.manifestId !== 'string') ||
        items.some(
          (i) =>
            typeof i !== 'object' ||
            i === null ||
            typeof (i as { resourceId?: unknown }).resourceId !== 'string' ||
            typeof (i as { versionRef?: unknown }).versionRef !== 'string' ||
            typeof (i as { digest?: unknown }).digest !== 'string'
        )
      ) {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '交付清单请求不合法。'
        });
      }
      const result = await delivery.draft({ tenantId: tenantOf(actor) }, actor, sessionId, {
        items: items as { resourceId: string; versionRef: string; digest: string }[],
        targets: targets as Parameters<typeof delivery.draft>[3]['targets'],
        ...(body.manifestId !== undefined ? { manifestId: body.manifestId } : {})
      });
      if (result.outcome === 'refused') {
        return sendError(request, reply, {
          status:
            result.code === 'session_not_found'
              ? 404
              : result.code === 'permission_denied'
                ? 403
                : result.code === 'digest_mismatch'
                  ? 422
                  : 400,
          code: result.code,
          message: result.message
        });
      }
      return reply.code(201).send({ manifest: result.manifest });
    });

    app.get('/api/v1/delivery-manifests/:manifestId', async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { manifestId } = request.params as { manifestId: string };
      const manifest = await delivery.get({ tenantId: tenantOf(actor) }, actor, manifestId);
      if (!manifest) {
        return sendError(request, reply, {
          status: 404,
          code: 'manifest_not_found',
          message: '交付清单不存在。'
        });
      }
      return reply.send({ manifest });
    });

    app.post('/api/v1/delivery-manifests/:manifestId/approval', async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { manifestId } = request.params as { manifestId: string };
      const result = await delivery.approve({ tenantId: tenantOf(actor) }, actor, manifestId);
      if (result.outcome === 'not_found' || result.outcome === 'not_pending') {
        return sendError(request, reply, {
          status: result.outcome === 'not_found' ? 404 : 409,
          code: result.outcome,
          message: result.outcome === 'not_found' ? '交付清单不存在。' : '清单不在待审批状态。'
        });
      }
      if (result.outcome === 'refused') {
        return sendError(request, reply, {
          status: 403,
          code: result.code,
          message: result.message
        });
      }
      return reply.send({ manifest: result.manifest });
    });

    app.post('/api/v1/delivery-manifests/:manifestId/execution', async (request, reply) => {
      const actor = requireActor(request, reply);
      if ('status' in actor) return reply;
      const { manifestId } = request.params as { manifestId: string };
      const body = request.body as { targetId?: unknown } | undefined;
      if (typeof body?.targetId !== 'string') {
        return sendError(request, reply, {
          status: 400,
          code: 'invalid_request',
          message: '缺少交付目标。'
        });
      }
      const result = await delivery.execute(
        { tenantId: tenantOf(actor) },
        manifestId,
        body.targetId,
        actor
      );
      if (result.outcome === 'not_found') {
        return sendError(request, reply, {
          status: 404,
          code: 'manifest_not_found',
          message: '交付清单或目标不存在。'
        });
      }
      if (result.outcome === 'not_approved') {
        return sendError(request, reply, {
          status: 409,
          code: 'not_approved',
          message: '清单尚未获批，不能执行。'
        });
      }
      if (result.outcome === 'no_channel') {
        // Honest: no production channel registered for this target yet.
        return sendError(request, reply, {
          status: 501,
          code: 'no_channel',
          message: '该交付目标尚无已接入的真实通道。'
        });
      }
      return reply.send({ manifest: result.manifest });
    });

    // Binary content download: bytes stay untouched by the response
    // compression registered in app-core.
    app.get(
      '/api/v1/delivery-manifests/:manifestId/content',
      { compress: false },
      async (request, reply) => {
        const actor = requireActor(request, reply);
        if ('status' in actor) return reply;
        const { manifestId } = request.params as { manifestId: string };
        const query = request.query as Record<string, string | undefined>;
        if (typeof query['resourceId'] !== 'string') {
          return sendError(request, reply, {
            status: 400,
            code: 'invalid_request',
            message: '缺少资源标识。'
          });
        }
        const result = await delivery.download(
          { tenantId: tenantOf(actor) },
          actor,
          manifestId,
          query['resourceId']
        );
        if (result.outcome === 'not_found') {
          return sendError(request, reply, {
            status: 404,
            code: 'manifest_not_found',
            message: '交付清单或条目不存在。'
          });
        }
        if (result.outcome === 'refused') {
          return sendError(request, reply, {
            status: 403,
            code: result.code,
            message: result.message
          });
        }
        reply.header('content-type', 'application/octet-stream');
        reply.header('x-content-digest', result.digest);
        return reply.send(Buffer.from(result.bytes));
      }
    );
  }
}
