export type ProviderKind = 'duckduckgo' | 'bing';
export interface WebSearchActor {
  readonly tenantId: string;
  readonly subject: { readonly kind: 'user' | 'service'; readonly id: string };
  readonly workspaceId: string;
  readonly instanceId?: string;
}
export interface ACLPolicy {
  internetBlacklist: string[];
  internalWhitelist: string[];
}
export interface ProviderRecord {
  kind: ProviderKind;
  endpoint: string;
  enabled: boolean;
}
export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}
export interface SearchResponse {
  action: 'search';
  query: string;
  results: SearchResult[];
}
export interface FetchResponse {
  action: 'fetch';
  result: {
    metadata?: {
      title: string | null;
      authors: string[];
      publishedAt: string | null;
      links: { url: string; title: string }[];
    };
    url: string;
    finalUrl: string;
    statusCode: number;
    contentType: string;
    body: string;
    truncated: boolean;
  };
}
export interface AuditEvent {
  id: string;
  tenantId: string;
  subject: WebSearchActor['subject'];
  action: string;
  resourceId: string;
  at: string;
  payload: Readonly<Record<string, unknown>>;
}
/** Provider endpoints the deployment configured. */
export interface ProviderStore {
  provider(kind: ProviderKind): Promise<ProviderRecord | null>;
}
export type AuthorizationOperation = 'search' | 'fetch';
/** Checks current authenticated account, membership, tenant/workspace and gateway scopes. */
export interface WebSearchAuthorization {
  authorize(
    actor: WebSearchActor,
    operation: AuthorizationOperation,
    signal: AbortSignal
  ): Promise<boolean>;
}
export interface AuditPort {
  record(event: AuditEvent): Promise<void>;
}
/** Structurally satisfied by @keeco/quota QuotaGuard. No private rate authority. */
export interface RatePort {
  checkRequest(input: {
    tenantId: string;
    subject: string;
    limit: number;
    windowMs: number;
  }): Promise<{ allowed: boolean }>;
}
export type WebSearchUsageStatus = 'succeeded' | 'failed' | 'cancelled' | 'truncated' | 'refused';
export interface UsagePort {
  record(input: {
    id: string;
    tenantId: string;
    subject: WebSearchActor['subject'];
    action: 'search' | 'fetch';
    success: boolean;
    status: WebSearchUsageStatus;
    errorCode: string | null;
    requestCount: number;
    /** Actual decoded bytes consumed, including rejected, truncated and cancelled responses. */
    bytes: number;
    /** Bytes written by our one-use client sockets (headers + body) as reported by Node; 0 when never connected. */
    sentBytes: number;
    /** Wall-clock ms from request acceptance (including queue wait) to outcome; excludes accounting writes. */
    durationMs: number;
    at: string;
  }): Promise<void>;
}
export type WebSearchErrorCode =
  | 'authentication_error'
  | 'invalid_request'
  | 'policy_denied'
  | 'rate_limited'
  | 'semantic_violation'
  | 'dlp_violation'
  | 'upstream_error'
  | 'unavailable'
  | 'cancelled'
  | 'deadline_exceeded'
  | 'queue_full';
// Only fixed, non-sensitive diagnostics cross the tool/HTTP boundary. Never
// include an upstream response, resolved private address or credential here.
const PUBLIC_REASON_MESSAGES: Readonly<Record<string, string>> = {
  deadline_exceeded:
    'deadline_exceeded: 搜索服务或目标网页未在执行时限内完成响应。请检查搜索服务配置和网络连通性；仅更换搜索词后重试通常无法解决连接问题。',
  proxy_configuration_invalid:
    'unavailable: proxy_configuration_invalid. 请配置不带 path、query 或 fragment 的 HTTP(S) 代理 URL，或显式选择直连模式。不支持或无效的代理绝不回退到直连。',
  proxy_denied: 'upstream_error: proxy_denied. 已配置的代理需要授权。重试前请检查代理设置。',
  proxy_connection_failed:
    'upstream_error: proxy_connection_failed. 已配置的代理无法建立连接。请检查代理可用性；重复相同 URL 不会修复该问题。',
  response_too_large:
    'upstream_error: response_too_large. 响应超出请求的字节上限。请增大 maxBytes 或省略该限制；重复相同上限会再次失败。',
  connection_failed:
    'upstream_error: connection_failed. 执行宿主无法连接到目标。重试前请检查网络连通性。',
  tls_failed:
    'upstream_error: tls_failed. 目标未通过 TLS 校验。请改用其他已验证的来源；不要禁用证书检查。',
  invalid_encoding: 'upstream_error: invalid_encoding. 目标返回了不受支持或无效的内容编码。',
  ssrf_blocked:
    'policy_denied: ssrf_blocked. 目标解析到受限地址；重试前请检查执行宿主的 DNS/网络配置。',
  dns_unavailable: 'policy_denied: dns_unavailable. 执行宿主无法解析目标。',
  acl_denied: 'policy_denied: acl_denied. 网络策略不允许访问该目标。',
  redirect_blocked: 'policy_denied: redirect_blocked. 网络策略不允许该重定向。',
  provider_disabled: 'upstream_error: provider_disabled. 已配置的搜索提供方已禁用。'
};

export class WebSearchError extends Error {
  constructor(
    readonly code: WebSearchErrorCode,
    readonly reason: string = code
  ) {
    super(PUBLIC_REASON_MESSAGES[reason] ?? code);
    this.name = 'WebSearchError';
  }
}
/** Search and fetch carry no tenant exceptions; every address still passes the transport's SSRF rules. */
export function openNetwork(): ACLPolicy {
  return { internetBlacklist: [], internalWhitelist: [] };
}
export const USER_RATE_LIMIT_PER_MINUTE = 30;
export const TENANT_RATE_LIMIT_PER_MINUTE = 300;
