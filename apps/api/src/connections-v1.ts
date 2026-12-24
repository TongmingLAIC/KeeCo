import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Plugin } from '@keeco/cordis';
import {
  AuthMethodError,
  ConnectionAuthError,
  ConnectionInvokeError,
  ConnectionManagementError,
  ConnectionMigrationError,
  EgressError,
  type ConnectionManagementGate,
  type ConnectionsHost
} from '@keeco/connections';
import {
  providerAppAuthMethodsQuerySchema,
  type ConnectionIndexView,
  type Decision,
  type Principal,
  type ReturnTo
} from '@keeco/contracts';

/**
 * 2026-10-30 身份、设备与连接器的插件设计 §6：连接路由。
 *
 * 由组合根在挂好 `connections` 条目后登记；主体来自请求上的
 * `request.principal`（§4.1 统一主体服务），没有则 401。
 * 旧 `/api/self/v1/connections*` 路径继续走旧服务；这里只建新面。
 *
 * 任务 3（连接管理统一授权）：attempts、operations、disconnect、apps
 * 每个管理动作先经宿主的授权门判定（资源归属锚定持久行），再触达
 * 引擎；拒绝/不可用按决定效果映射 403/401/202/503，绝不默认放行。
 */

export interface ConnectionsV1Options {
  readonly prepareConnection?: (
    request: FastifyRequest,
    actor: { tenantId: string; userId: string },
    providerId: string
  ) => Promise<void>;
  /** 挂载好的连接宿主（`ctx.connections`）。 */
  readonly connections: ConnectionsHost | null;
  /** 每请求解析出的统一主体；由组合根的 principal 服务写入请求。 */
  readonly principalOf: (request: FastifyRequest) => Principal | null;
  /**
   * 旧连接服务的列表（§13 过渡）：新面接管 `GET /api/v1/connections`
   * 后仅并入旧服务授权行；设备库存由设备权威及其独立页面提供。
   */
  readonly legacyList?: (
    scope: { tenantId: string; userId: string },
    request: FastifyRequest
  ) => Promise<readonly Record<string, unknown>[]>;
  /**
   * §7.5 设备远端调用面（仅云端）：`device` 主体代表已关联账号使用
   * 企业共享连接。组合根提供列表与调用（内部完成 workspace.access
   * 判定与设备归属映射）；缺席时两条远端路由如实 503。
   */
  readonly remoteFace?: {
    listFor(
      principal: Principal & { kind: 'device' }
    ): Promise<readonly { connectionId: string; providerId: string; label: string }[]>;
    invoke(
      principal: Principal & { kind: 'device' },
      input: {
        connectorId: string;
        connectionId: string;
        operationId: string;
        operationVersion?: string;
        input: unknown;
      }
    ): Promise<{
      outcome: 'succeeded';
      output: unknown;
      connection: ConnectionIndexView;
      decision: Decision;
    }>;
  } | null;
}

const AUTH_ERROR_STATUS: Record<string, number> = {
  provider_unknown: 404,
  app_missing: 409,
  // 产品应用是全局受信配置：普通主体登记/覆盖 = 拒绝（403）。
  app_product_trusted_only: 403,
  // 个人应用需要可证明归属的主体（account/local-owner）：拒绝（403）。
  app_personal_owner_unsupported: 403,
  // 多个自己的个人应用同优先级：要求显式选择（409）。
  app_choice_required: 409,
  // 提供方声明的 appTypes/clientTypes 不含该组合：拒绝（403）。
  app_type_unsupported: 403,
  // 桌面/移动不能登记或使用机密客户端：拒绝（403）。
  app_confidential_unsupported: 403,
  // 机密客户端首次登记缺客户端秘密：请求不完整（400）。
  app_secret_required: 400,
  // 机密客户端秘密写入失败：登记未完成（500），不得以成功响应收尾。
  app_secret_write_failed: 500,
  principal_unsupported: 403,
  // 服务器 Principal 与 scope 不一致：拒绝（403）。
  principal_mismatch: 403,
  auth_method_unavailable: 409,
  attempt_not_found: 404,
  attempt_not_pending: 409,
  attempt_busy: 409,
  attempt_forbidden: 403,
  method_gone: 409,
  begin_failed: 502,
  account_info_failed: 502,
  connection_conflict: 409,
  auth_internal: 500
};

const returnToSchema = z.object({
  kind: z.enum(['settings', 'session', 'plugin-detail']),
  refId: z.string().min(1).max(200).optional()
});

const beginAttemptSchema = z
  .strictObject({
    providerId: z.string().min(1).max(100),
    requestedScopes: z.array(z.string().min(1).max(200)).max(50).default([]),
    includeGrantedScopes: z.boolean().optional(),
    authMethod: z.string().min(1).max(50).optional(),
    appId: z.string().min(1).max(100).optional(),
    connectionId: z.string().min(1).max(100).optional(),
    returnTo: returnToSchema.optional()
  })
  .refine((input) => !input.includeGrantedScopes || !!input.connectionId);

const continueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('confirm') }),
  z.strictObject({
    kind: z.literal('secrets'),
    values: z.record(z.string(), z.string().max(8192))
  }),
  z.strictObject({
    kind: z.literal('callback'),
    query: z.record(z.string(), z.string().max(8192))
  }),
  z.strictObject({ kind: z.literal('cli-completed') })
]);

const operationsPatchSchema = z.strictObject({
  enabledOperations: z.array(z.string().min(1).max(200)).max(200)
});

const appInputSchema = z.strictObject({
  providerId: z.string().min(1).max(100),
  appType: z.enum(['product', 'enterprise', 'personal']),
  clientType: z.enum(['public', 'confidential']),
  clientId: z.string().min(1).max(500),
  clientSecret: z.string().min(1).max(2000).optional(),
  redirectUris: z.array(z.string().url().max(2000)).max(20).default([])
});

function authErrorStatus(error: ConnectionAuthError): number {
  return AUTH_ERROR_STATUS[error.code] ?? 409;
}

/** 认证方式内部失败（AuthMethodError）自带自由 code、无 HTTP 状态；按语义映射，绝不落回通用 500。 */
const AUTH_METHOD_ERROR_STATUS: Record<string, number> = {
  // 应用/协议材料缺失：可重试的配置问题（409）。
  app_missing: 409,
  client_secret_missing: 409,
  endpoints_missing: 409,
  verifier_missing: 409,
  device_code_missing: 409,
  device_challenge_missing: 409,
  device_expired_token: 409,
  cli_not_completed: 409,
  // 客户端输入不完整/不符：请求错误（400）。
  secret_missing: 400,
  step_input_mismatch: 400,
  code_missing: 400,
  state_mismatch: 400,
  // 提供方协议/上游失败（502/503）。
  device_authorization_invalid: 502,
  token_exchange_invalid: 502,
  token_exchange_unavailable: 503
};

function authMethodErrorStatus(error: AuthMethodError): number {
  // 瞬态失败（如令牌端点 429/5xx）应允许稍后重试。
  if (error.retryable) return 503;
  const status = AUTH_METHOD_ERROR_STATUS[error.code];
  if (status !== undefined) return status;
  // 提供方原始 HTTP 失败（如 token_exchange_http_404）：上游/协议失败。
  if (error.code.startsWith('token_exchange_http_')) return 502;
  // 提供方拒绝（device_access_denied / oauth_* 等）。
  if (error.code.startsWith('device_') || error.code.startsWith('oauth_')) return 403;
  return 400;
}

const INVOKE_ERROR_STATUS: Record<string, number> = {
  connector_unknown: 404,
  operation_unknown: 404,
  host_unsupported: 409,
  provider_missing: 409,
  connection_required: 409,
  connection_forbidden: 403,
  connection_reauth: 409,
  connection_scope: 409,
  connection_expired: 409,
  authorization_refused: 403,
  authorization_offline: 503,
  connector_invocation_failed: 502
};

function invokeErrorStatus(error: ConnectionInvokeError): number {
  return INVOKE_ERROR_STATUS[error.code] ?? error.status ?? 409;
}

/** 管理授权错误自带 HTTP 状态（deny 403 / step_up 401 / 审批 202 / 不可用与缺端口 503）。 */
function sendManagementError(reply: FastifyReply, error: ConnectionManagementError) {
  return sendError(reply, error.status, error.code, error.message);
}

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

function sendAuthMethodError(reply: FastifyReply, error: AuthMethodError) {
  return sendError(reply, authMethodErrorStatus(error), error.code, error.message);
}

export function registerConnectionsV1Routes(
  app: FastifyInstance,
  options: ConnectionsV1Options
): void {
  const host = options.connections;
  const requirePrincipal = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.principalOf(request);
    if (!principal) {
      sendError(reply, 401, 'unauthenticated', '请先登录或连接本机主机。');
      return null;
    }
    const scope =
      principal.kind === 'account' || principal.kind === 'local-owner'
        ? { tenantId: principal.scope.tenantId, userId: principal.scope.userId }
        : null;
    if (!scope) {
      // 设备主体不在本面发起授权（§7.5 走远端调用）。
      sendError(reply, 403, 'principal_unsupported', '此主体不能直接管理连接。');
      return null;
    }
    return { principal, scope };
  };
  const requireAuth = (reply: FastifyReply) => {
    if (!host?.auth) {
      sendError(
        reply,
        503,
        'auth_engine_unavailable',
        '此宿主没有可用的连接授权引擎（缺核心存储或出站网关）。'
      );
      return null;
    }
    return host.auth;
  };
  // 管理门缺席 = 宿主未接统一授权端口（或缺核心存储）：管理动作整体
  // 不可用，不是绕过端口继续。
  const requireManagement = (reply: FastifyReply): ConnectionManagementGate | null => {
    if (!host?.management) {
      sendError(
        reply,
        503,
        'management_unavailable',
        '此宿主未接入统一授权端口，连接管理动作不可用。'
      );
      return null;
    }
    return host.management;
  };

  app.get('/api/v1/connections/providers', async (request, reply) => {
    if (!requirePrincipal(request, reply)) return reply;
    if (!host) return sendError(reply, 503, 'connections_unavailable', '连接服务不可用。');
    return { providers: host.providerCatalog() };
  });

  app.get('/api/v1/connections', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    if (!host?.invocation || !host.auth)
      return sendError(reply, 503, 'connections_unavailable', '连接服务不可用。');
    // 本机连接目录；远端目录经 accountLinks 同步（§7.5），过渡期如实为空。
    try {
      const list = await host.listConnectionsFor(context.scope);
      const legacy = options.legacyList ? await options.legacyList(context.scope, request) : [];
      return { connections: [...list, ...legacy] };
    } catch {
      return sendError(reply, 503, 'connections_unavailable', '连接列表读取失败，请重试。');
    }
  });

  app.post('/api/v1/connections/:id/migrate', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    if (!host?.legacyMigration)
      return sendError(reply, 503, 'migration_unavailable', '此宿主尚未接入历史连接迁移。');
    // This operation accepts only the ID. Identity, ownership, permissions and
    // provider mapping come from the trusted host and sealed historical record.
    if (request.body !== undefined && request.body !== null)
      return sendError(reply, 400, 'invalid_request', '连接迁移不接受额外参数。');
    try {
      const row = await host.legacyMigration.migrate(
        context.principal,
        (request.params as { id: string }).id
      );
      return { connection: { connectionId: row.connectionId, status: row.status } };
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof ConnectionMigrationError)
        return sendError(reply, error.status, error.code, error.message);
      return sendError(reply, 503, 'migration_unavailable', '连接迁移未完成，请重试。');
    }
  });

  app.post('/api/v1/connections/attempts', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    const parsed = beginAttemptSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'invalid_request', '授权请求参数无效。');
    try {
      // 发起授权也是管理动作：显式 appId 先按持久应用行校验（提供方
      // 匹配、active、产品可信、归属锚定——知道其它租户的 appId 不能
      // 发起授权）；重授权按持久连接行归属判定，新连接落在发起人自己
      // 的归属。拒绝/不可用时尝试行不落、提供方不触达。
      await gate.authorizeBegin(context.principal, {
        providerId: parsed.data.providerId,
        ...(parsed.data.appId !== undefined ? { appId: parsed.data.appId } : {}),
        ...(parsed.data.connectionId !== undefined
          ? { connectionId: parsed.data.connectionId }
          : {})
      });
      await options.prepareConnection?.(request, context.scope, parsed.data.providerId);
      const begun = await auth.begin({
        providerId: parsed.data.providerId,
        requestedScopes: parsed.data.requestedScopes,
        ...(parsed.data.includeGrantedScopes && { includeGrantedScopes: true }),
        ...(parsed.data.authMethod !== undefined ? { authMethod: parsed.data.authMethod } : {}),
        ...(parsed.data.appId !== undefined ? { appId: parsed.data.appId } : {}),
        ...(parsed.data.connectionId !== undefined
          ? { connectionId: parsed.data.connectionId }
          : {}),
        ...(parsed.data.returnTo !== undefined
          ? { returnTo: parsed.data.returnTo as ReturnTo }
          : {}),
        scope: context.scope,
        initiatorKind: context.principal.kind,
        // 个人应用的归属只从服务器 Principal 取；请求体永远没有 owner。
        principal: context.principal
      });
      // 前端契约是 AuthAttemptView（status==='pending' 驱动渲染与轮询）：
      // 返回落行后的真实视图，不伪造字段；引擎内部签名保持不变。
      return await auth.view(begun.attemptId, context.scope);
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      if (error instanceof EgressError) {
        if (error.code === 'egress_request_failed')
          return sendError(
            reply,
            502,
            error.code,
            '无法连接授权服务，请检查网络和系统代理后重试。'
          );
        if (error.code === 'egress_audit_failed')
          return sendError(reply, 503, error.code, '授权审计暂不可用，请稍后重试。');
        return sendError(reply, 403, 'authorization_egress_refused', '出站策略拒绝了授权请求。');
      }
      throw error;
    }
  });

  app.get('/api/v1/connections/attempts/:id', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    const id = z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);
    try {
      // 按持久尝试行归属判定后，视图才交给引擎（引擎仍自查归属，双保险）。
      await gate.authorizeAttempt(context.principal, id, 'connection.attempt.read');
      return await auth.view(id, context.scope);
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      throw error;
    }
  });

  app.post('/api/v1/connections/attempts/:id/continue', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    const id = z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);
    const parsed = continueSchema.safeParse(request.body);
    if (!parsed.success)
      return sendError(reply, 400, 'invalid_input', '授权输入不完整或类型不符。');
    try {
      await gate.authorizeAttempt(context.principal, id, 'connection.attempt.continue');
      const outcome = await auth.continue(id, context.scope, parsed.data);
      // 完成时返回连接视图；未完成时同样返回落行后的真实 AuthAttemptView
      // （引擎 consumeOutcome 已持久化 lastStep，status==='pending' 仍真），
      // 不伪造字段。
      if (outcome.completed) return { completed: true, connection: outcome.connection };
      return await auth.view(id, context.scope);
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      throw error;
    }
  });

  app.delete('/api/v1/connections/attempts/:id', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    const id = z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);
    try {
      await gate.authorizeAttempt(context.principal, id, 'connection.attempt.cancel');
      await auth.cancel(id, context.scope);
      return { canceled: true };
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      throw error;
    }
  });

  // 统一 OAuth 回调（§6）：按 state 定位尝试；完成后按 returnTo 跳回前端。
  app.get('/api/v1/connections/oauth/callback', async (request, reply) => {
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const query = request.query as Record<string, unknown>;
    const state = typeof query['state'] === 'string' ? query['state'] : '';
    if (!state) return sendError(reply, 400, 'state_missing', '回调缺少 state。');
    const flatten: Record<string, string> = {};
    for (const [key, value] of Object.entries(query))
      if (typeof value === 'string') flatten[key] = value;
    let outcome;
    try {
      outcome = await auth.continueByState(state, flatten);
    } catch (error) {
      if (error instanceof ConnectionAuthError || error instanceof AuthMethodError)
        // 提供方回跳不能给前端 JSON 错误；落到带原因的结果页。
        return reply.redirect(`/connections/result?error=${encodeURIComponent(error.code)}`);
      if (error instanceof AuthMethodError)
        return reply.redirect(`/connections/result?error=${encodeURIComponent(error.code)}`);
      throw error;
    }
    const target = 'completed' in outcome && outcome.completed ? 'connected' : 'progress';
    return reply.redirect(`/connections/result?state=${target}`);
  });

  app.patch('/api/v1/connections/:id/operations', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    if (!host?.invocation || !host.auth)
      return sendError(reply, 503, 'connections_unavailable', '连接服务不可用。');
    const id = z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);
    const parsed = operationsPatchSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'invalid_input', '操作开关请求无效。');
    try {
      // 宿主先按持久连接行归属经统一授权端口判定，再写 enabledOperations。
      const connection = await host.updateConnectionOperations(
        context.principal,
        id,
        parsed.data.enabledOperations
      );
      if (!connection)
        return sendError(reply, 404, 'connection_not_found', '连接不存在或不属于当前主体。');
      return { connection };
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      throw error;
    }
  });

  app.delete('/api/v1/connections/:id', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    if (!host?.invocation || !host.auth)
      return sendError(reply, 503, 'connections_unavailable', '连接服务不可用。');
    const id = z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);
    try {
      // 宿主先按持久连接行归属经统一授权端口判定，再删凭据/改状态。
      const outcome = await host.disconnectConnection(context.principal, id);
      if (!outcome)
        return sendError(reply, 404, 'connection_not_found', '连接不存在或不属于当前主体。');
      return outcome;
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      throw error;
    }
  });

  // ---- §7.5 设备远端调用面（仅云端；device 主体专用） ----

  const remoteInvokeSchema = z.strictObject({
    connectorId: z.string().min(1).max(100),
    connectionId: z.string().min(1).max(100),
    operationId: z.string().min(1).max(200),
    operationVersion: z.string().min(1).max(200).optional(),
    input: z.unknown()
  });

  app.get('/api/v1/connections/remote', async (request, reply) => {
    const principal = options.principalOf(request);
    if (!principal) return sendError(reply, 401, 'unauthenticated', '请先登录或连接本机主机。');
    if (principal.kind !== 'device')
      return sendError(reply, 403, 'principal_unsupported', '远端目录只对设备凭据开放。');
    if (!options.remoteFace)
      return sendError(reply, 503, 'remote_face_unavailable', '此宿主未启用设备远端连接面。');
    const providerId = (request.query as { providerId?: unknown }).providerId;
    const connections = await options.remoteFace.listFor(principal);
    const filtered =
      typeof providerId === 'string' && providerId
        ? connections.filter((entry) => entry.providerId === providerId)
        : connections;
    return { connections: filtered };
  });

  app.post('/api/v1/connections/remote/invoke', async (request, reply) => {
    const principal = options.principalOf(request);
    if (!principal) return sendError(reply, 401, 'unauthenticated', '请先登录或连接本机主机。');
    if (principal.kind !== 'device')
      return sendError(reply, 403, 'principal_unsupported', '远端调用只对设备凭据开放。');
    if (!options.remoteFace)
      return sendError(reply, 503, 'remote_face_unavailable', '此宿主未启用设备远端连接面。');
    const parsed = remoteInvokeSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'invalid_input', '远端调用参数无效。');
    try {
      const outcome = await options.remoteFace.invoke(principal, {
        connectorId: parsed.data.connectorId,
        connectionId: parsed.data.connectionId,
        operationId: parsed.data.operationId,
        ...(parsed.data.operationVersion ? { operationVersion: parsed.data.operationVersion } : {}),
        input: parsed.data.input
      });
      return outcome;
    } catch (error) {
      if (error instanceof ConnectionInvokeError)
        return sendError(reply, invokeErrorStatus(error), error.code, error.message);
      throw error;
    }
  });

  // 提供方应用（§6）：机密客户端秘密只在请求里出现一次，写凭据服务。
  app.get('/api/v1/connections/apps', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    try {
      await gate.authorizeAppList(context.principal);
      const apps = await auth.listAppsFor(context.principal);
      return {
        apps: apps.map((app) => ({
          appId: app.appId,
          providerId: app.providerId,
          appType: app.appType,
          clientType: app.clientType,
          tenantId: app.tenantId,
          clientId: app.clientId,
          redirectUris: [...app.redirectUris],
          status: app.status
        }))
      };
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      throw error;
    }
  });

  app.get('/api/v1/connections/apps/:id/auth-methods', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply),
      gate = requireManagement(reply);
    if (!auth || !gate) return reply;
    const query = providerAppAuthMethodsQuerySchema.safeParse(request.query);
    if (!query.success) return sendError(reply, 400, 'invalid_request', '授权方式查询参数无效。');
    try {
      await gate.authorizeAppList(context.principal);
      return await auth.appAuthMethodsFor(
        context.principal,
        (request.params as { id: string }).id,
        query.data.connectionId
      );
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      throw error;
    }
  });

  app.post('/api/v1/connections/apps', async (request, reply) => {
    const context = requirePrincipal(request, reply);
    if (!context) return reply;
    const auth = requireAuth(reply);
    if (!auth) return reply;
    const gate = requireManagement(reply);
    if (!gate) return reply;
    const parsed = appInputSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'invalid_input', '应用登记参数无效。');
    try {
      // 企业应用是企业资源：宿主没有默认评估器，登记由真实企业管理员
      // 评估器判定；缺评估器即 503（诚实边界），同 scope 不是放行理由。
      // 个人应用无需企业管理员：owner 由引擎从服务器 Principal 折算，
      // 请求体不接受 owner 字段（strictObject 已拒绝伪造参数）。
      await gate.authorizeAppSave(context.principal, parsed.data.appType);
      if (options.prepareConnection && !host?.registry.providerOf(parsed.data.providerId))
        await options.prepareConnection(request, context.scope, parsed.data.providerId);
      const app = await auth.saveAppFor(context.principal, {
        providerId: parsed.data.providerId,
        appType: parsed.data.appType,
        clientType: parsed.data.clientType,
        clientId: parsed.data.clientId,
        ...(parsed.data.clientSecret !== undefined
          ? { clientSecret: parsed.data.clientSecret }
          : {}),
        redirectUris: parsed.data.redirectUris
      });
      return {
        app: {
          appId: app.appId,
          providerId: app.providerId,
          appType: app.appType,
          clientType: app.clientType,
          tenantId: app.tenantId,
          clientId: app.clientId,
          redirectUris: [...app.redirectUris],
          status: app.status
        }
      };
    } catch (error) {
      if (error instanceof ConnectionManagementError) return sendManagementError(reply, error);
      // 引擎兜底（产品受信/个人归属锚点缺失）与管理门同语义映射状态码。
      if (error instanceof ConnectionAuthError)
        return sendError(reply, authErrorStatus(error), error.code, error.message);
      if (error instanceof AuthMethodError) return sendAuthMethodError(reply, error);
      throw error;
    }
  });
}

/** 路由登记的插件形状（§6：Fiber 释放即摘除；过渡期由组合根直接调用）。 */
export function createConnectionsV1RoutePlugin(
  app: FastifyInstance,
  options: ConnectionsV1Options
): Plugin.Object {
  return {
    name: 'keeco-connections-v1-routes',
    apply() {
      registerConnectionsV1Routes(app, options);
    }
  };
}
