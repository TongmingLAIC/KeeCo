import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mcpConnectionProfiles } from '@keeco/contracts';
import { StandardPluginError } from '@keeco/plugin-platform';
import {
  inspectMcpHttpEndpoint,
  McpBoundaryError,
  type InstalledMcpApprovalView,
  type InstalledMcpOwner,
  type InstalledMcpPrincipal,
  type InstalledMcpStore,
  type Json,
  type McpRuntimeCapabilityStatement
} from '@keeco/protocol-mcp';

/**
 * Installed-MCP management surface. Operator approval and
 * revocation of outbound MCP connections, plus the human decision port for
 * peer elicitation. There is NO legacy contract for these paths (the old
 * system never exposed MCP administration); the shape follows the existing
 * API conventions — fail() envelope, session guard via PROTECTED_API_PREFIXES,
 * per-request directory permission judgment (mcp.approve) for administration.
 * Input decisions instead belong to the authenticated request owner.
 *
 * The owner service owns all semantics (endpoint/tool/credential validation,
 * optimistic concurrency, secret sealing); this file validates request shape,
 * derives the principal from the session (never the body), and maps errors.
 * sealedHeaders never leave the service layer: listing strips them again here
 * so a future service change cannot leak ciphertext through this surface.
 */

export interface McpAdminActor {
  readonly tenantId: string;
  readonly userId: string;
}

export { McpInputDecisionMailbox as McpInputDecisionRegistry } from '@keeco/protocol-mcp';
import { McpInputDecisionMailbox as McpInputDecisionRegistry } from '@keeco/protocol-mcp';
export interface McpAdminRouteOptions {
  readonly owner: Pick<InstalledMcpOwner, 'approve' | 'revokeApproval'>;
  readonly store: InstalledMcpStore;
  readonly decisions: McpInputDecisionRegistry;
  /** Deployment workspace fact (config.runtime.workspaceId), the approval scope dimension. */
  readonly workspaceId: string;
  readonly resolveActor: (
    request: FastifyRequest
  ) => McpAdminActor | null | Promise<McpAdminActor | null>;
  /** Directory-backed per-request judgment; false when the plane is absent. */
  readonly hasPermission: (actor: McpAdminActor, permission: 'mcp.approve') => Promise<boolean>;
  /**
   * R08.6: the structured capability statement derived from the runtime's
   * actual implemented operations — the public entry returns this instead
   * of a bare support constant.
   */
  readonly capabilities: () => McpRuntimeCapabilityStatement;
}

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

const MCP_ERROR_STATUS: Record<string, number> = {
  not_authorized: 403,
  authority_unavailable: 503,
  approval_conflict: 409,
  approval_missing: 404,
  installation_changed: 409,
  component_missing: 404,
  endpoint_not_approved: 422,
  credential_header_forbidden: 400,
  unsupported_profile: 400,
  stdio_host_missing: 503,
  executable_not_approved: 422,
  spawn_failed: 503
};

function sendServiceError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (error instanceof McpBoundaryError) {
    fail(reply, request, MCP_ERROR_STATUS[error.code] ?? 400, error.code, 'MCP 请求被拒绝。');
    return true;
  }
  if (error instanceof StandardPluginError) {
    if (error.code === 'not_found')
      fail(
        reply,
        request,
        404,
        'mcp_installation_missing',
        '未找到此 MCP 安装记录，请刷新后重试。'
      );
    else if (error.code === 'unauthorized')
      fail(reply, request, 403, 'not_authorized', '当前身份没有执行此操作的权限。');
    else fail(reply, request, 400, 'mcp_platform_error', 'MCP 平台操作未完成，请稍后重试。');
    return true;
  }
  return false;
}

const approveSchema = z.strictObject({
  installationId: z.string().min(1).max(200),
  componentId: z.string().min(1).max(200),
  packageDigest: z.string().min(1).max(200),
  /** Current approval revision (null when none exists); mismatch is a conflict. */
  expectedRevision: z.number().int().min(0).nullable(),
  /** HTTP approvals pin the endpoint; a stdio approval sends ''. */
  url: z.string().max(2048),
  addresses: z.array(z.string().min(1).max(200)).max(16),
  allowPrivateNetwork: z.boolean(),
  profile: z.enum(mcpConnectionProfiles).optional(),
  tools: z.unknown().optional(),
  headers: z.record(z.string().min(1).max(200), z.string().min(1).max(8192)),
  preserveCredentials: z.boolean().optional(),
  /** stdio only: the child's ENTIRE sealed environment; never combined with headers. */
  environment: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/), z.string().min(1).max(8192))
    // zod 4 records have no `.max()`; bound the entry count with a refinement
    // (same rejection semantics: at most 64 environment entries).
    .refine(
      (entries) => Object.keys(entries).length <= 64,
      'environment may contain at most 64 entries'
    )
    .optional()
});

const revokeSchema = z.strictObject({
  installationId: z.string().min(1).max(200),
  componentId: z.string().min(1).max(200),
  packageDigest: z.string().min(1).max(200),
  expectedRevision: z.number().int().min(0)
});

const decideSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  action: z.enum(['accept', 'decline', 'cancel']),
  content: z.unknown().optional()
});

export function registerMcpAdminRoutes(app: FastifyInstance, options: McpAdminRouteOptions): void {
  const { owner, store, decisions, workspaceId, resolveActor, hasPermission, capabilities } =
    options;

  /** Session-derived approval-scope principal; the body never supplies identity. */
  const principalOf = (actor: McpAdminActor): InstalledMcpPrincipal => ({
    tenantId: actor.tenantId,
    workspaceId,
    subjectId: actor.userId,
    subjectKind: 'user',
    source: 'http-session'
  });

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<McpAdminActor | null> => {
    const actor = await resolveActor(request);
    if (!actor) {
      fail(reply, request, 401, 'authentication_required', '请先登录。');
      return null;
    }
    return actor;
  };

  const requireApproveScope = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<McpAdminActor | null> => {
    const actor = await requireActor(request, reply);
    if (!actor) return null;
    if (await hasPermission(actor, 'mcp.approve')) return actor;
    fail(reply, request, 403, 'mcp_unauthorized', '需要 MCP 管理权限才能执行此操作。');
    return null;
  };

  const handle = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<T>
  ): Promise<FastifyReply | T> => {
    try {
      return await fn();
    } catch (error) {
      if (sendServiceError(error, request, reply)) return reply;
      throw error;
    }
  };

  app.get('/api/v1/mcp/approvals', async (request, reply) => {
    const actor = await requireApproveScope(request, reply);
    if (!actor) return reply;
    const query = request.query as {
      installationId?: string;
      componentId?: string;
      scope?: string;
    };
    // Tenant-scoped read through the store's own transaction (no-op mutation);
    // the read path takes no write and leaves every row untouched.
    const rows = await store.transact(actor.tenantId, (state) =>
      state.approvals
        .filter(
          (row) =>
            row.principal.workspaceId === workspaceId &&
            (query.scope !== 'own' ||
              (row.principal.subjectKind === 'user' && row.principal.subjectId === actor.userId)) &&
            (query.installationId === undefined || row.installationId === query.installationId) &&
            (query.componentId === undefined || row.componentId === query.componentId)
        )
        .map((row): InstalledMcpApprovalView => {
          // Strip the ciphertext explicitly; void marks intent for lint.
          const { sealedHeaders, ...view } = row;
          void sealedHeaders;
          const bindings = state.bindings.filter(
            (item) => item.approvalId === row.id && item.approvalRevision === row.revision
          );
          const binding =
            bindings.find((item) => item.state === 'ready') ??
            bindings.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          const connectionInfo = bindings
            .flatMap((item) => (item.connectionInfo ? [item.connectionInfo] : []))
            .sort((a, b) => b.connectedAt.localeCompare(a.connectedAt))[0];
          return {
            ...view,
            profile: 'auto',
            tools: binding?.tools.map((tool) => tool.name) ?? [],
            ...(connectionInfo ? { connectionInfo } : {})
          };
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    );
    return { data: rows };
  });

  app.post('/api/v1/mcp/endpoint-addresses', async (request, reply) => {
    const actor = await requireApproveScope(request, reply);
    if (!actor) return reply;
    const parsed = z.strictObject({ url: z.string().max(2048) }).safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, 'mcp_invalid_request', 'MCP 服务地址无效。');
    try {
      const { addresses, privateNetwork } = await inspectMcpHttpEndpoint(parsed.data.url);
      if (addresses.length > 16)
        return fail(
          reply,
          request,
          422,
          'mcp_endpoint_unresolved',
          '服务域名解析出的地址过多，请检查地址配置。'
        );
      return { data: { addresses, privateNetwork } };
    } catch {
      return fail(
        reply,
        request,
        422,
        'mcp_endpoint_unresolved',
        '无法解析服务域名，请检查 JSON 中的地址和网络连接。'
      );
    }
  });
  app.post('/api/v1/mcp/approvals', async (request, reply) => {
    const actor = await requireApproveScope(request, reply);
    if (!actor) return reply;
    const parsed = approveSchema.safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, 'mcp_invalid_request', '请求内容无效，请检查后重试。');
    return handle(request, reply, async () => {
      const view = await owner.approve({
        principal: principalOf(actor),
        installationId: parsed.data.installationId,
        componentId: parsed.data.componentId,
        packageDigest: parsed.data.packageDigest,
        expectedRevision: parsed.data.expectedRevision,
        url: parsed.data.url,
        addresses: parsed.data.addresses,
        allowPrivateNetwork: parsed.data.allowPrivateNetwork,
        profile: 'auto',
        headers: parsed.data.headers,
        ...(parsed.data.preserveCredentials !== undefined
          ? { preserveCredentials: parsed.data.preserveCredentials }
          : {}),
        ...(parsed.data.environment !== undefined ? { environment: parsed.data.environment } : {})
      });
      return reply.code(201).send({ data: view });
    });
  });

  app.post('/api/v1/mcp/approvals/revoke', async (request, reply) => {
    const actor = await requireApproveScope(request, reply);
    if (!actor) return reply;
    const parsed = revokeSchema.safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, 'mcp_invalid_request', '请求内容无效，请检查后重试。');
    return handle(request, reply, async () => {
      const view = await owner.revokeApproval({
        principal: principalOf(actor),
        installationId: parsed.data.installationId,
        componentId: parsed.data.componentId,
        packageDigest: parsed.data.packageDigest,
        expectedRevision: parsed.data.expectedRevision
      });
      return { data: view };
    });
  });

  app.get('/api/v1/mcp/capabilities', async (request, reply) => {
    const actor = await requireApproveScope(request, reply);
    if (!actor) return reply;
    // R08.6: structured support/refusal derived from the operations the MCP
    // runtime actually implements — a refusal states its reason here; it is
    // never reduced to a bare constant on this surface.
    return { data: capabilities() };
  });

  app.get('/api/v1/mcp/input-requests', async (request, reply) => {
    // The mailbox enforces tenant, workspace, user and request-lifetime ownership.
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    return { data: await decisions.list(actor.tenantId, workspaceId, actor.userId) };
  });

  app.post('/api/v1/mcp/input-requests/decide', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    const parsed = decideSchema.safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, 'mcp_invalid_request', '请求内容无效，请检查后重试。');
    const settled = await decisions.settle(
      parsed.data.requestId,
      actor.tenantId,
      workspaceId,
      parsed.data.action,
      parsed.data.content as Json | undefined,
      actor.userId
    );
    if (!settled)
      return fail(
        reply,
        request,
        404,
        'input_request_missing',
        '未找到此补充输入请求，可能已处理或已失效。'
      );
    return { data: { requestId: parsed.data.requestId, action: parsed.data.action } };
  });
}
