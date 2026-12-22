import {
  registerRepositoryAuthorization,
  type RepositoryOAuthOptions
} from './repository-authorization.js';
import { ProjectError, type ProjectRepository } from '@keeco/plugins/sessions';
import {
  repositoryIntegrateReviewSchema,
  repositoryIntegrateSchema,
  repositoryCompareRequestSchema,
  repositoryCompareFileSchema,
  repositoryFetchRequestSchema,
  projectIdSchema,
  projectRepositorySetSchema,
  type RemoteRepositoryView
} from '@keeco/contracts';
import {
  repositoryConnectionSchema,
  repositoryPageSchema,
  repositoryRefSchema,
  repositoryBranchesQuerySchema,
  repositoryPullListSchema,
  repositoryPullRefSchema,
  repositoryPullFilesSchema,
  repositoryPullCreateSchema,
  repositoryPushListSchema,
  repositoryPushLookupSchema,
  repositoryPushReviewSchema,
  repositoryPushRequestSchema
} from '@keeco/contracts';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ConnectionError, ConnectorInvokeError, type ConnectionsService } from '@keeco/connections';
import { DeviceTrustError } from '@keeco/identity';

/**
 * 连接器 HTTP 入口 — the user's connected external-service accounts.
 *
 * Routes stay thin (validate → map errors → call the service): the
 * connection lifecycle, scope rules and revoke propagation live in the
 * credential seam's ConnectionsService, and every response is a
 * presence view — the sealed credential material never crosses this surface,
 * never enters an AgentSpec, and never appears in a run binding.
 *
 * /api/v1/* with no self/center prefixes; data scoping comes from the
 * authenticated principal (own connections + organization-shared ones).
 */

const connectRequestSchema = z.strictObject({
  connectorId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'connectorId must be a lowercase identifier'),
  visibility: z.enum(['personal', 'organization']).default('personal'),
  /** Adapter-interpreted consent/account payload (opaque to the route). */
  account: z.record(z.string(), z.unknown())
});

const connectionRefSchema = z.strictObject({
  connectionId: z
    .string()
    .min(1)
    .max(128)
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      'connectionId must be a UUID v7'
    )
});

const STATUS_OF_CODE: Record<string, number> = {
  connector_invalid_input: 400,
  connector_unknown: 400,
  connector_not_found: 404,
  connector_unauthorized: 403,
  connector_scope_insufficient: 403,
  connector_revoked: 409,
  connector_expired: 409,
  connector_unavailable: 503,
  connector_connection_required: 409,
  connector_account_selection_required: 409
};

export interface ConnectorRouteOptions {
  connections: ConnectionsService;
  repositoryOAuth?: RepositoryOAuthOptions;
  projects?: ProjectRepository;
  readToken?: (request: FastifyRequest) => string | null;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  /**
   * 2026-10-30 设计 §6/§13：新连接面（connections-v1）接管
   * `GET /api/v1/connections` 并并入旧服务行时，旧路由让出该路径；
   * 其余旧路由（connect/disconnect/refresh/…）保持不动。
   */
  omitListRoute?: boolean;
}

export function registerConnectorRoutes(
  app: FastifyInstance,
  options: ConnectorRouteOptions
): void {
  registerRepositoryAuthorization(
    app,
    options.connections,
    options.resolveActor,
    options.repositoryOAuth
  );
  const sendError = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    code: string,
    message: string
  ) => {
    request.log.warn({ code }, 'connector route refused');
    reply.code(status).send({ error: { code, message } });
  };

  const requireActor = (
    request: FastifyRequest,
    reply: FastifyReply
  ): { tenantId: string; userId: string } | null => {
    const actor = options.resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const mapConnectionError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof ProjectError) {
      sendError(
        request,
        reply,
        error.code === 'project_conflict' ? 409 : 403,
        error.code,
        error.message
      );
      return;
    }
    if (error instanceof DeviceTrustError) {
      sendError(request, reply, error.statusCode, error.code, error.message);
      return;
    }
    if (error instanceof ConnectionError) {
      sendError(request, reply, STATUS_OF_CODE[error.code] ?? 400, error.code, error.message);
      return;
    }
    if (error instanceof ConnectorInvokeError && error.code === 'connector_effect_unknown') {
      sendError(request, reply, 409, error.code, error.message);
      return;
    }
    if (error instanceof ConnectorInvokeError && error.code.startsWith('repository_')) {
      if (['repository_review_changed', 'repository_command_changed'].includes(error.code)) {
        sendError(request, reply, 409, error.code, error.message);
        return;
      }
      const status =
        error.code === 'repository_token_invalid'
          ? 409
          : error.code === 'repository_access_denied'
            ? 403
            : error.code === 'repository_not_found'
              ? 404
              : error.code === 'repository_rate_limited'
                ? 429
                : [
                      'repository_invalid_token',
                      'repository_invalid_input',
                      'repository_account_mismatch'
                    ].includes(error.code)
                  ? 400
                  : 502;
      sendError(request, reply, status, error.code, error.message);
      return;
    }
    sendError(
      request,
      reply,
      500,
      'connector_connection_failed',
      '连接服务暂时不可用，请稍后重试。'
    );
  };

  /** Public capability catalog: adapters + operations, zero account facts. */
  app.get('/api/v1/connectors', async (request, reply) => {
    if (!requireActor(request, reply)) return reply;
    return reply.send({ connectors: options.connections.catalog() });
  });

  /** The caller's own connections plus organization-shared ones. */
  const listConnectionsRoute = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    try {
      const token = options.readToken?.(request);
      const connections = await options.connections.list(
        actor.tenantId,
        actor.userId,
        token ? { token } : undefined
      );
      return reply.send({ connections });
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  };
  if (!options.omitListRoute) app.get('/api/v1/connections', listConnectionsRoute);
  /** 新连接面接管列表路径时，旧路由仍以旧别名应答（§13）。 */
  if (options.omitListRoute) {
    app.get('/api/self/v1/connections', listConnectionsRoute);
    app.get('/api/center/v1/connections', listConnectionsRoute);
  }

  /** Connect one account (账号选择): consent input → one connected account. */
  app.post('/api/v1/connections', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = connectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '连接请求不合法。');
      return reply;
    }
    await options.repositoryOAuth?.prepareConnection?.(request, actor, parsed.data.connectorId);
    try {
      const connection = await options.connections.connect({
        tenantId: actor.tenantId,
        userId: actor.userId,
        connectorId: parsed.data.connectorId,
        visibility: parsed.data.visibility,
        account: parsed.data.account
      });
      return reply.code(201).send({ connection });
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connections/:connectionId/credential', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const reference = connectionRefSchema.safeParse(request.params);
    const input = z
      .strictObject({ accessToken: z.string().min(8).max(4096) })
      .safeParse(request.body);
    if (!reference.success || !input.success) {
      sendError(request, reply, 400, 'invalid_request', '凭据更新请求不合法。');
      return reply;
    }
    try {
      return {
        connection: await options.connections.updateCredential(
          actor.tenantId,
          actor.userId,
          reference.data.connectionId,
          input.data
        )
      };
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });
  app.post('/api/v1/connections/:connectionId/operations', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const reference = connectionRefSchema.safeParse(request.params);
    const input = z
      .strictObject({
        allowed: z.boolean().optional(),
        operations: z
          .array(z.string().regex(/^[a-z][a-z0-9-]*$/))
          .min(1)
          .max(50)
      })
      .safeParse(request.body);
    if (!reference.success || !input.success) {
      sendError(request, reply, 400, 'invalid_request', '授权请求不合法。');
      return reply;
    }
    try {
      return {
        connection: await options.connections.grantOperations(
          actor.tenantId,
          actor.userId,
          reference.data.connectionId,
          input.data.operations,
          input.data.allowed
        )
      };
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  if (options.projects)
    app.post('/api/v1/projects/:projectId/repository', async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const actor = requireActor(request, reply);
      if (!actor) return reply;
      const id = projectIdSchema.safeParse((request.params as { projectId: string }).projectId);
      const parsed = projectRepositorySetSchema.safeParse(request.body);
      if (!id.success || !parsed.success) {
        sendError(request, reply, 400, 'invalid_request', '请检查仓库关联信息。');
        return reply;
      }
      try {
        const project = await options.projects!.get(actor, id.data);
        if (project.revision !== parsed.data.expectedRevision)
          throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
        let link = parsed.data.repository;
        if (link) {
          const result = (await options.connections.invoke(
            actor.tenantId,
            actor.userId,
            {
              connectorId: link.provider,
              connectionId: link.connectionId,
              operations: ['repository']
            },
            'repository',
            { owner: link.owner, repo: link.repo }
          )) as { repository: RemoteRepositoryView };
          const remote = result.repository;
          if (
            remote.externalId !== link.externalId ||
            remote.provider !== link.provider ||
            remote.fullName !== `${link.owner}/${link.repo}`
          )
            throw new ProjectError('project_conflict', '仓库身份已变化，请重新选择仓库。');
          link = {
            provider: remote.provider,
            connectionId: link.connectionId,
            externalId: remote.externalId,
            owner: remote.owner,
            repo: remote.name,
            branch: link.branch
          };
        }
        return {
          project: await options.projects!.setRepository(
            actor,
            id.data,
            parsed.data.expectedRevision,
            link
          )
        };
      } catch (error) {
        mapConnectionError(request, reply, error);
        return reply;
      }
    });

  for (const [path, operation, schema] of [
    ['/api/v1/repositories/integrate-review', 'integrate-review', repositoryIntegrateReviewSchema],
    ['/api/v1/repositories/compare', 'compare', repositoryCompareRequestSchema],
    ['/api/v1/repositories/compare-file', 'compare-file', repositoryCompareFileSchema],
    ['/api/v1/repositories/push-review', 'push-review', repositoryPushReviewSchema],
    ['/api/v1/repositories/push-submissions', 'push-submissions', repositoryPushListSchema],
    ['/api/v1/repositories', 'repositories', repositoryPageSchema],
    ['/api/v1/repositories/entry', 'repository', repositoryRefSchema],
    ['/api/v1/repositories/branches', 'branches', repositoryBranchesQuerySchema],
    ['/api/v1/repositories/tags', 'tags', repositoryBranchesQuerySchema],
    ['/api/v1/repositories/releases', 'releases', repositoryBranchesQuerySchema],
    ['/api/v1/repositories/pull-submissions', 'pull-submissions', repositoryRefSchema],
    ['/api/v1/repositories/pulls', 'pull-requests', repositoryPullListSchema],
    ['/api/v1/repositories/pull', 'pull-request', repositoryPullRefSchema],
    ['/api/v1/repositories/pull-files', 'pull-files', repositoryPullFilesSchema]
  ] as const) {
    app.get(path, async (request, reply) => {
      const actor = requireActor(request, reply);
      if (!actor) return reply;
      const query = objectQuery(request.query);
      const { provider, connectionId, ...input } = query;
      const selection = repositoryConnectionSchema.safeParse({ provider, connectionId });
      if ('page' in input) input.page = Number(input.page);
      if ('perPage' in input) input.perPage = Number(input.perPage);
      if ('number' in input) input.number = Number(input.number);
      const parsed = schema.safeParse(input);
      if (!selection.success || !parsed.success) {
        sendError(request, reply, 400, 'invalid_request', '仓库请求参数不合法。');
        return reply;
      }
      const controller = new AbortController();
      const closed = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', closed);
      try {
        const projectId = (parsed.data as Record<string, unknown>)['projectId'];
        if (options.projects && typeof projectId === 'string') {
          try {
            await options.connections.authorizeUse(actor.tenantId, actor.userId, {
              connectorId: selection.data.provider,
              connectionId: selection.data.connectionId,
              operations: [operation]
            });
          } catch (error) {
            if (error instanceof ConnectionError && error.code === 'connector_scope_insufficient') {
              sendError(request, reply, 403, error.code, error.message);
              return reply;
            }
            sendError(request, reply, 404, 'connector_not_found', '仓库连接或项目不存在。');
            return reply;
          }
          try {
            await options.projects.get(actor, projectId);
          } catch (error) {
            if (error instanceof ProjectError && error.code === 'project_denied') {
              sendError(request, reply, 403, error.code, error.message);
              return reply;
            }
            throw error;
          }
        }
        return await options.connections.invoke(
          actor.tenantId,
          actor.userId,
          {
            connectorId: selection.data.provider,
            connectionId: selection.data.connectionId,
            operations: [operation]
          },
          operation,
          parsed.data,
          { signal: controller.signal }
        );
      } catch (error) {
        mapConnectionError(request, reply, error);
        return reply;
      } finally {
        reply.raw.off('close', closed);
      }
    });
  }

  app.post('/api/v1/repositories/pulls', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = repositoryConnectionSchema
      .extend(repositoryPullCreateSchema.shape)
      .safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '合并请求内容不合法。');
      return reply;
    }
    const { provider, connectionId, ...input } = parsed.data;
    try {
      // A disconnected browser is not proof that a remote write was cancelled.
      // The connector owns its bounded dispatch and persists its observed outcome.
      return await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: provider, connectionId, operations: ['create-pull'] },
        'create-pull',
        input
      );
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/repositories/fetch', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = repositoryConnectionSchema
      .extend(repositoryFetchRequestSchema.shape)
      .safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '获取请求参数不合法。');
      return reply;
    }
    const { provider, connectionId, ...input } = parsed.data;
    const controller = new AbortController();
    const closed = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once('close', closed);
    try {
      return await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: provider, connectionId, operations: ['fetch'] },
        'fetch',
        input,
        { signal: controller.signal }
      );
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    } finally {
      reply.raw.off('close', closed);
    }
  });
  app.post('/api/v1/repositories/pushes/verify', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = repositoryConnectionSchema
      .extend(repositoryPushLookupSchema.shape)
      .safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '推送核验请求不合法。');
      return reply;
    }
    const { provider, connectionId, ...input } = parsed.data;
    const controller = new AbortController();
    const closed = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once('close', closed);
    try {
      return await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: provider, connectionId, operations: ['verify-push'] },
        'verify-push',
        input,
        { signal: controller.signal }
      );
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    } finally {
      reply.raw.off('close', closed);
    }
  });

  app.post('/api/v1/repositories/integrate', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = repositoryConnectionSchema
      .extend(repositoryIntegrateSchema.shape)
      .safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '合入请求内容不合法。');
      return reply;
    }
    const { provider, connectionId, ...input } = parsed.data;
    try {
      return await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: provider, connectionId, operations: ['integrate'] },
        'integrate',
        input
      );
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/repositories/pushes', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = repositoryConnectionSchema
      .extend(repositoryPushRequestSchema.shape)
      .safeParse(request.body);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '推送请求内容不合法。');
      return reply;
    }
    const { provider, connectionId, ...input } = parsed.data;
    try {
      // Browser disconnects never justify repeating a remote write. The bounded
      // connector persists its outcome; the owner can query push-submissions.
      return await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: provider, connectionId, operations: ['push'] },
        'push',
        input
      );
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  /** Revoke (撤销传播): owner-only; every later resolution refuses. */
  app.post('/api/v1/connections/:connectionId/disconnect', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = connectionRefSchema.safeParse(request.params);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '授权引用不合法。');
      return reply;
    }
    try {
      const connection = await options.connections.disconnect(
        actor.tenantId,
        actor.userId,
        parsed.data.connectionId
      );
      return reply.send({ connection });
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });

  /** Explicit refresh: rotates the sealed material under the store lock. */
  app.post('/api/v1/connections/:connectionId/refresh', async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return reply;
    const parsed = connectionRefSchema.safeParse(request.params);
    if (!parsed.success) {
      sendError(request, reply, 400, 'invalid_request', '授权引用不合法。');
      return reply;
    }
    try {
      const connection = await options.connections.refresh(
        actor.tenantId,
        actor.userId,
        parsed.data.connectionId
      );
      return reply.send({ connection });
    } catch (error) {
      mapConnectionError(request, reply, error);
      return reply;
    }
  });
}

function objectQuery(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}
