import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';

/** HTTP errors and validation for native plugin management. */
export type PluginHttpErrorCode =
  | 'plugin_management_invalid_request'
  | 'plugin_management_not_configured'
  | 'plugin_management_not_found'
  | 'plugin_management_conflict'
  | 'plugin_management_permission_denied'
  | 'idempotency_key_required'
  | 'plugin_configuration_unavailable';

export class PluginHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: PluginHttpErrorCode,
    message: string,
    readonly extensions: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'PluginHttpError';
  }
}

export const pluginFail = {
  invalid: (message: string) =>
    new PluginHttpError(400, 'plugin_management_invalid_request', message),
  notConfigured: () =>
    new PluginHttpError(503, 'plugin_management_not_configured', '当前部署未配置插件管理服务。'),
  notFound: () =>
    new PluginHttpError(404, 'plugin_management_not_found', '未找到此插件管理资源，请刷新后重试。'),
  conflict: (message: string) => new PluginHttpError(409, 'plugin_management_conflict', message),
  denied: () =>
    new PluginHttpError(
      403,
      'plugin_management_permission_denied',
      '需要插件管理权限，请检查当前账号授权。'
    ),
  idempotency: () =>
    new PluginHttpError(400, 'idempotency_key_required', '请求缺少幂等键，请刷新后重试。')
};

/** RFC9457 problem envelope with the legacy extensions ("error" mirrors detail). */
export function pluginProblem(
  reply: FastifyReply,
  request: FastifyRequest,
  error: unknown
): FastifyReply {
  const failure =
    error instanceof PluginHttpError
      ? error
      : new PluginHttpError(
          500,
          'plugin_management_invalid_request',
          '插件管理服务内部错误，请稍后重试。'
        );
  const detail = `${failure.message} [${failure.code}]`;
  return reply.code(failure.status).send({
    type: 'about:blank',
    title: failure.message,
    status: failure.status,
    code: failure.code,
    detail,
    error: detail,
    requestId: request.id,
    ...failure.extensions
  });
}

// ---------------------------------------------------------------------------
// digests, ids, canonical JSON
// ---------------------------------------------------------------------------

export const sha256Hex = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export const canonicalJson = (value: unknown): string => JSON.stringify(sortValue(value));

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, entry]) => [key, sortValue(entry)])
    );
  }
  return value;
}

export const digestOf = (value: unknown): string => `sha256:${sha256Hex(canonicalJson(value))}`;
export function allowedQuery(
  request: FastifyRequest,
  allowed: readonly string[]
): Record<string, string> {
  const raw = request.query as Record<string, string | string[] | undefined>;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((!allowed.includes(key) && key !== 'tenantId') || Array.isArray(value)) {
      throw pluginFail.invalid('查询参数无效。');
    }
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The unchanged client sends a tenant hint; it cannot widen the session's data scope. */
export function assertTenantContext(request: FastifyRequest, tenantId: string): void {
  const supplied = (request.query as Record<string, unknown>)['tenantId'];
  if (supplied !== undefined && supplied !== tenantId) throw pluginFail.denied();
}

export function requireString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw pluginFail.invalid(message);
  return value.trim();
}

/** Legacy single-value JSON reader for small command bodies. */
export function readJsonObjectBody(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw pluginFail.invalid('请求体必须是 JSON 对象。');
  }
  return body as Record<string, unknown>;
}

export function idempotencyKey(request: FastifyRequest): string {
  const header = request.headers['idempotency-key'];
  const value = (Array.isArray(header) ? header[0] : header) ?? '';
  if (value.trim() === '' || value.length > 256) throw pluginFail.idempotency();
  return value.trim();
}
