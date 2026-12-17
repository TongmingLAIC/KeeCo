/**
 * Interaction routes — the HTTP surface of the
 * ClientPort. Each route validates, maps errors to honest status codes, and
 * drives a per-request ClientPortService bound to the authenticated
 * principal. The realtime frame/control lanes (WSS) are a separate slice:
 * they need the CDP frame source and an upgrade-guard protocol entry that do
 * not exist yet — nothing here pretends they do.
 */

import { sameOrigin } from './management-credentials.js';
import { requestOwner } from './host.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  browserViewportSchema,
  clientHelloSchema,
  clientKindSchema,
  clientPresentationSchema,
  negotiateProtocolVersion,
  optionalCapabilityTokenSchema,
  protocolVersionSchema,
  humanControlActionSchema
} from '@keeco/interaction-contracts';
import type { HumanLaunchInput, HumanInteractionPrincipal } from './interaction-human-launch.js';
import { ClientPortError, type ClientPortService } from '@keeco/interaction-view';

const paramsSchema = z.strictObject({ resourceId: z.string().min(1).max(128) });

const actionBodySchema = z.strictObject({
  action: humanControlActionSchema,
  intent: z.string().max(2_000).optional(),
  /** Controller token from takeover; human input dies at the boundary without it. */
  controllerToken: z.string().min(1).max(128)
});

const viewBodySchema = z.strictObject({
  clientKind: clientKindSchema,
  presentation: clientPresentationSchema,
  wants: z.array(optionalCapabilityTokenSchema).max(32).optional()
});

const stopBodySchema = z.strictObject({ reason: z.string().min(1).max(128) });
const resumeBodySchema = z.strictObject({
  desktopMode: z.enum(['background', 'realtime']).optional(),
  expectedFence: z.number().int().nonnegative().optional()
});

/**
 * Target annotation submission: the picker's element marks bound to
 * the observation they were made in. Freshness (revision against the live
 * surface) is proven server-side — a stale mark is a 409 with the current
 * revision, so the client re-observes and prompts re-selection, never a
 * silent record of dead coordinates.
 */
const annotateBodySchema = z.strictObject({
  annotations: z
    .array(
      z.strictObject({
        targetRef: z.string().min(1).max(200),
        observationId: z.string().min(1).max(128),
        revision: z.number().int().min(1),
        note: z.string().max(2000).default(''),
        transformRevision: z.number().int().min(1).optional()
      })
    )
    .min(1)
    .max(16)
});

const deliveryParamsSchema = z.strictObject({ deliveryId: z.string().min(1).max(128) });

const eventsQuerySchema = z.strictObject({
  kind: z.literal('business').optional(),
  cursor: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

const observeQuerySchema = z.strictObject({
  modes: z
    .string()
    .regex(/^(dom|image)(,(dom|image))*$/)
    .optional()
});

const frameParamsSchema = z.strictObject({
  resourceId: z.string().min(1).max(128),
  attachmentId: z.string().min(1).max(128)
});

const listQuerySchema = z.strictObject({
  kind: z.enum(['browser', 'computer']).optional(),
  // Browser Use ④-2: the explicit session face — only resources this
  // session's runs opened (recorded at browser.open). Owner-scoped at the
  // port; another account's session id lists nothing.
  sessionId: z.string().min(1).optional()
});

/**
 * The session authenticated but no authoritative account could be resolved
 * for it (AGENTS.md accountId 边界) — the interaction owner surface refuses
 * with 403 rather than keying access by any other id space.
 */
class AccountResolutionRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountResolutionRequiredError';
  }
}

/** Status for each typed refusal — precise, never a blanket 500. */
const CLIENT_PORT_STATUS: Record<ClientPortError['code'], number> = {
  resource_not_found: 404,
  already_human_controlled: 409,
  not_controller: 409,
  handoff_pending: 409,
  handback_observation_failed: 503,
  observer_missing: 503,
  view_not_negotiable: 409,
  observation_stale: 409,
  annotation_invalid: 422,
  delivery_not_found: 404,
  resource_use_forbidden: 403,
  not_implemented: 501
};

export interface InteractionRouteOptions {
  /**
   * Per-principal port factory. Returns null when the interaction stack is
   * not composed in this profile — routes answer 503 honestly, never fake.
   */
  launch?(principal: HumanInteractionPrincipal, input: HumanLaunchInput): Promise<unknown>;
  associateSession?(
    principal: HumanInteractionPrincipal,
    resourceId: string,
    sessionId: string
  ): Promise<void>;
  afterHandback?(
    tenantId: string,
    userId: string,
    resourceId: string,
    fence: number,
    execute: boolean
  ): Promise<{ sessionId: string; installationId: string; controlVersion: number } | undefined>;
  prepareWorkflowReturn?(
    tenantId: string,
    userId: string,
    resourceId: string,
    fence: number
  ): Promise<boolean>;
  isWorkflowReturnPrepared?(
    tenantId: string,
    userId: string,
    resourceId: string,
    fence: number
  ): Promise<boolean>;
  beforeTakeover?(tenantId: string, userId: string, resourceId: string): Promise<void>;
  locateWorkflowForm?(
    principal: NonNullable<FastifyRequest['localActor']>,
    input: { sessionId: string; resourceId: string; nodeId: string; handoffId: string }
  ): Promise<boolean>;
  apps?(subjectId: string): Promise<Array<{ appRef: string; name: string }>>;
  portFor(accountId: string): ClientPortService | null;
  /** Local protocol version the hello gate compares against. */
  protocolVersion: { major: number; minor: number };
}

export function registerInteractionRoutes(app: FastifyInstance, options: InteractionRouteOptions) {
  app.register(async (routes) => {
    routes.addHook('onRequest', async (request, reply) => {
      if (!request.localActor && !request.sessionPrincipal && !request.accountPrincipal)
        return reply.code(401).send({
          error: { code: 'authentication_required', message: '需要登录。', requestId: request.id }
        });
    });
    routes.setErrorHandler((error: unknown, request, reply) => {
      if (error instanceof ClientPortError) {
        const status = CLIENT_PORT_STATUS[error.code];
        return reply.code(status).send({
          error: {
            code: error.code,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail })
          }
        });
      }
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          error: { code: 'invalid_request', message: '交互请求参数无效。', requestId: request.id }
        });
      }
      if (error instanceof AccountResolutionRequiredError) {
        return reply.code(403).send({
          error: {
            code: 'account_resolution_required',
            message: error.message,
            requestId: request.id
          }
        });
      }
      request.log.error({ err: error }, 'interaction route failure');
      return reply.code(503).send({
        error: {
          code: 'interaction_unavailable',
          message: '交互服务暂时不可用。',
          requestId: request.id
        }
      });
    });

    const port = (request: FastifyRequest): ClientPortService => {
      // AGENTS.md accountId 边界: the owner-facing interaction surface is
      // keyed by the authoritative account the session layer resolved —
      // never the legacy user id. A session without one (trusted-local, or
      // a compat subject whose account cannot be resolved) refuses
      // explicitly with 403; it does not fall back to user.id.
      const subjectId = requestOwner(request)?.id;
      if (!subjectId)
        throw new AccountResolutionRequiredError(
          '会话未能解析到权威账号（accountId），交互资源面拒绝访问。'
        );
      const service = options.portFor(subjectId);
      if (!service) throw new Error('interaction stack not composed');
      return service;
    };
    const resourceIdOf = (request: FastifyRequest): string =>
      paramsSchema.parse(request.params).resourceId;

    // hello/negotiate: the version gate is real; the effective-capability
    // answer needs the authority composition (WP04 stack wired into the
    // profile), which this slice does not have — refuse precisely.
    routes.post('/api/v1/interactions/:resourceId/hello', async (request, reply) => {
      const hello = clientHelloSchema.parse(request.body);
      const decision = negotiateProtocolVersion(options.protocolVersion, hello.protocolVersion);
      if (!decision.compatible)
        return reply
          .code(400)
          .send({ error: { code: 'unsupported_major', message: '协议主版本不兼容。' } });
      return reply.code(501).send({
        error: {
          code: 'negotiation_pending',
          message: '能力协商等待授权层接线（WP06 后续片）。'
        }
      });
    });

    routes.post('/api/v1/interactions/resources', async (request, reply) => {
      port(request);
      const body = z
        .union([
          z.strictObject({
            kind: z.literal('computer'),
            desktop: z.literal(true),
            sessionId: z.string().uuid().optional()
          }),
          z.strictObject({
            kind: z.literal('browser'),
            replacesResourceId: z.string().uuid().optional(),
            restartOnly: z.literal(true).optional(),
            sessionId: z.string().uuid().optional(),
            url: z
              .url()
              .max(2048)
              .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol))
          }),
          z.strictObject({
            kind: z.literal('computer'),
            sessionId: z.string().uuid().optional(),
            appRef: z
              .string()
              .regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/)
              .max(256)
          })
        ])
        .parse(request.body);
      if ('desktop' in body && (!request.localActor || !sameOrigin(request)))
        throw new ClientPortError('resource_use_forbidden', '请在本机 KeeCo 会话中连接桌面。');
      if (!options.launch) throw new ClientPortError('not_implemented', '此主机尚未配置直接启动。');
      return reply.code(201).send(
        await options.launch(
          request.localActor
            ? { kind: 'local-owner', ...request.localActor }
            : request.accountPrincipal
              ? {
                  accountId: request.accountPrincipal.authentication.accountId,
                  accountAuthentication: request.accountPrincipal.authentication
                }
              : request.sessionPrincipal!,
          body
        )
      );
    });
    routes.post('/api/v1/interactions/:resourceId/session', async (request) => {
      port(request);
      const { sessionId } = z.strictObject({ sessionId: z.string().uuid() }).parse(request.body);
      if (!options.associateSession || !request.localActor)
        throw new ClientPortError('not_implemented', '此主机尚未配置会话资源绑定。');
      await options.associateSession(
        { kind: 'local-owner', ...request.localActor },
        resourceIdOf(request),
        sessionId
      );
      return { associated: true };
    });
    routes.get('/api/v1/interactions/computer-use/apps', async (request) => {
      port(request);
      if (!options.apps)
        throw new ClientPortError('not_implemented', '此主机尚未配置 Computer Use。');
      return { apps: await options.apps(requestOwner(request)!.id) };
    });

    routes.post('/api/v1/interactions/:resourceId/native-view', async (request) => {
      const body = z
        .strictObject({ controllerToken: z.string().min(1).max(128).optional() })
        .parse(request.body);
      return {
        grant: await port(request).nativePresentation(resourceIdOf(request), body.controllerToken)
      };
    });

    routes.post('/api/v1/interactions/:resourceId/viewport', async (request) => {
      const { resourceId } = paramsSchema.parse(request.params);
      const body = z
        .strictObject({
          viewport: browserViewportSchema,
          controllerToken: z.string().min(1).max(128)
        })
        .parse(request.body);
      return port(request).resizeViewport(resourceId, body.viewport, body.controllerToken);
    });

    routes.get('/api/v1/interactions/:resourceId/navigation', async (request) =>
      port(request).pageInfo(paramsSchema.parse(request.params).resourceId)
    );
    routes.post('/api/v1/interactions/:resourceId/navigation', async (request) => {
      const { resourceId } = paramsSchema.parse(request.params);
      const body = z
        .union([
          z.strictObject({
            url: z
              .url()
              .max(2048)
              .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol)),
            controllerToken: z.string().min(1).max(128)
          }),
          z.strictObject({
            command: z.enum(['back', 'forward', 'reload']),
            controllerToken: z.string().min(1).max(128)
          })
        ])
        .parse(request.body);
      return 'command' in body
        ? port(request).navigateHistory(resourceId, body.command, body.controllerToken)
        : port(request).navigate(resourceId, body.url, body.controllerToken);
    });

    routes.get('/api/v1/interactions/resources', async (request) => {
      const query = listQuerySchema.parse(request.query ?? {});
      return {
        resources: await port(request).listResources(query.kind, query.sessionId)
      };
    });

    routes.get('/api/v1/interactions/browser-activity', async (request) => ({
      resources: await port(request).browserActivity()
    }));

    routes.get('/api/v1/interactions/:resourceId/state', async (request) =>
      port(request).stateFacts(resourceIdOf(request))
    );

    routes.post('/api/v1/interactions/:resourceId/workflow-form', async (request) => {
      if (!request.localActor || !options.locateWorkflowForm)
        throw new ClientPortError('resource_use_forbidden', '无法定位此工作流表单。');
      const resourceId = resourceIdOf(request);
      const { sessionId, nodeId, handoffId } = z
        .strictObject({
          sessionId: z.uuid(),
          nodeId: z.string().min(1).max(128),
          handoffId: z.uuid()
        })
        .parse(request.body);
      const service = port(request);
      const resources = await service.listResources('browser', sessionId);
      if (!resources.some((resource) => resource.resourceId === resourceId))
        throw new ClientPortError('resource_use_forbidden', '无法访问此会话网页。');
      const state = await service.stateFacts(resourceId);
      return {
        located:
          !state.agentHasControl &&
          (await options.locateWorkflowForm(request.localActor, {
            sessionId,
            resourceId,
            nodeId,
            handoffId
          }))
      };
    });

    // Live observation for the owner's target surface; read-only, so
    // it stays available during human control.
    routes.get('/api/v1/interactions/:resourceId/observe', async (request) => {
      const query = observeQuerySchema.parse(request.query ?? {});
      const modes = (query.modes === undefined ? 'dom' : query.modes)
        .split(',')
        .filter((mode) => mode === 'dom' || mode === 'image') as ('dom' | 'image')[];
      return port(request).observe(resourceIdOf(request), modes);
    });

    // Frame pixels by dataRef (§12.1: lanes carry metadata only). Owner-only;
    // unknown/cross-account attachments both answer 404 (no existence leak).
    routes.get('/api/v1/interactions/:resourceId/frames/:attachmentId', async (request, reply) => {
      const params = frameParamsSchema.parse(request.params);
      const frame = await port(request).frameBytes(params.resourceId, params.attachmentId);
      reply.header('content-type', frame.mimeType);
      // Frames are fence-scoped live captures, not cacheable assets.
      reply.header('cache-control', 'no-store');
      const { buffer, byteOffset, byteLength } = frame.bytes;
      return reply.send(Buffer.from(buffer, byteOffset, byteLength));
    });

    routes.get('/api/v1/interactions/:resourceId/events', async (request) => {
      const query = eventsQuerySchema.parse(request.query);
      return port(request).events({
        resourceId: resourceIdOf(request),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.limit === undefined ? {} : { limit: query.limit })
      });
    });

    routes.post('/api/v1/interactions/:resourceId/view', async (request) => {
      const body = viewBodySchema.parse(request.body);
      return port(request).view({
        resourceId: resourceIdOf(request),
        clientKind: body.clientKind,
        presentation: body.presentation,
        ...(body.wants === undefined ? {} : { wants: body.wants })
      });
    });

    routes.post('/api/v1/interactions/:resourceId/takeover', async (request) => {
      const id = resourceIdOf(request);
      const actor = request.localActor;
      const client = port(request);
      if (actor) await options.beforeTakeover?.(actor.tenantId, actor.userId, id);
      return client.takeover(id);
    });

    routes.post('/api/v1/interactions/:resourceId/controller-token', async (request) => {
      const token = await port(request).controllerToken(resourceIdOf(request));
      return { controllerToken: token };
    });

    routes.post('/api/v1/interactions/:resourceId/resume', async (request) => {
      const id = resourceIdOf(request);
      const { expectedFence, desktopMode } = resumeBodySchema.parse(request.body ?? {});
      const actor = request.localActor;
      const execute = (request.query as { workflow?: string }).workflow === 'true';
      const { prepareWorkflowReturn, isWorkflowReturnPrepared } = options;
      const workflow =
        actor && execute && prepareWorkflowReturn && isWorkflowReturnPrepared
          ? {
              prepare: (fence: number) =>
                prepareWorkflowReturn(actor.tenantId, actor.userId, id, fence),
              isPrepared: (fence: number) =>
                isWorkflowReturnPrepared(actor.tenantId, actor.userId, id, fence)
            }
          : undefined;
      if (desktopMode && (!actor || !sameOrigin(request) || expectedFence === undefined || execute))
        throw new ClientPortError('resource_use_forbidden', '请在本机电脑操作标签页选择交接模式。');
      const result = await port(request).resume(id, expectedFence, workflow, desktopMode);
      const continuation = actor
        ? await options.afterHandback?.(actor.tenantId, actor.userId, id, result.fence, execute)
        : undefined;
      return continuation && execute ? { ...result, continuation } : result;
    });

    routes.post('/api/v1/interactions/:resourceId/stop', async (request) => {
      const body = stopBodySchema.parse(request.body);
      return port(request).stop(resourceIdOf(request), body.reason);
    });

    // Human action: receipt/refused are BOTH domain answers (200) — the
    // client vocabulary distinguishes them; only contract failures are 4xx.
    routes.post('/api/v1/interactions/:resourceId/action', async (request) => {
      const body = actionBodySchema.parse(request.body);
      return port(request).submitAction({
        resourceId: resourceIdOf(request),
        action: body.action,
        controllerToken: body.controllerToken
      });
    });

    // Target annotations: owner marks recorded
    // against a proven-fresh observation revision. Recorded marks are the
    // audit trail; reaching the model stays with the Session steer pipeline.
    routes.post('/api/v1/interactions/:resourceId/annotations', async (request) => {
      const body = annotateBodySchema.parse(request.body);
      await port(request).annotateTargets(
        resourceIdOf(request),
        body.annotations.map((mark) => ({
          targetRef: mark.targetRef,
          observationId: mark.observationId,
          revision: mark.revision,
          note: mark.note,
          ...(mark.transformRevision === undefined
            ? {}
            : { transformRevision: mark.transformRevision })
        }))
      );
      return { recorded: body.annotations.length };
    });

    routes.get('/api/v1/interactions/:resourceId/annotations', async (request) => ({
      annotations: await port(request).listAnnotations(resourceIdOf(request))
    }));

    // Delivered files (WP09 文件接收): per-call receiveFiles plus the
    // owner-scoped resource listing for form-independent surfaces.
    routes.get('/api/v1/interactions/:resourceId/deliveries', async (request) => ({
      deliveries: await port(request).listDeliveries(resourceIdOf(request))
    }));

    routes.get('/api/v1/interactions/deliveries/:deliveryId', async (request) => {
      const params = deliveryParamsSchema.parse(request.params);
      return { files: await port(request).receiveFiles(params.deliveryId) };
    });
  });
}

export { protocolVersionSchema };
