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
    'unavailable: proxy_configuration_invalid. Configure an HTTP(S) proxy URL without a path, query or fragment, or explicitly select direct mode. Unsupported or invalid proxies never fall back to direct access.',
  proxy_denied:
    'upstream_error: proxy_denied. The configured proxy requires authorization. Check proxy settings before retrying.',
  proxy_connection_failed:
    'upstream_error: proxy_connection_failed. The configured proxy could not establish the connection. Check proxy availability; repeating the same URL will not repair it.',
  response_too_large:
    'upstream_error: response_too_large. The response exceeds the requested byte limit. Increase maxBytes or omit it; repeating the same limit will fail again.',
  connection_failed:
    'upstream_error: connection_failed. The execution host could not connect to the destination. Check network connectivity before retrying.',
  tls_failed:
    'upstream_error: tls_failed. The destination did not pass TLS validation. Use another verified source; do not disable certificate checks.',
  invalid_encoding:
    'upstream_error: invalid_encoding. The destination returned an unsupported or invalid content encoding.',
  ssrf_blocked:
    'policy_denied: ssrf_blocked. The destination resolves to a restricted address; check the execution host DNS/network configuration before retrying.',
  dns_unavailable:
    'policy_denied: dns_unavailable. The execution host could not resolve the destination.',
  acl_denied: 'policy_denied: acl_denied. The destination is not allowed by the network policy.',
  redirect_blocked:
    'policy_denied: redirect_blocked. The redirect is not allowed by the network policy.',
  provider_disabled:
    'upstream_error: provider_disabled. The configured search provider is disabled.'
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
