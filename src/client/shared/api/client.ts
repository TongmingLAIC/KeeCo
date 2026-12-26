import { enterpriseAuthoringOperation } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  credentialAudienceFor,
  getManagementGeneration,
  managementRequestHeaders,
  MANAGEMENT_SESSION_EXPIRED
} from './credentialAudience';
import { CLIENT_APP_HEADER, getClientApp, type ClientApp } from './clientApp';
import { ApiError, apiProblemBodyCode, readErrorMessage } from './errors';
import {
  isOutageResponse,
  markOutageError,
  observedFetch,
  reportServiceOutage,
  reportServiceReachable,
  setServiceProbe
} from './serviceAvailability';
import {
  classifyAuthChallenge,
  getSessionGeneration,
  isSessionAttemptPending,
  markSessionAbsent,
  requestAuthChallenge
} from './session';
import { getActiveTenantScope } from './tenantScope';
import { fetchReadWithRecovery } from './readRecovery';
import { handleMobileNativeApiRequest } from './mobileNativeTransport';
import { withRequestDeadline } from './requestDeadline';

export const TENANT_CONTEXT_QUERY = 'tenantId';
const SESSION_PROBE = '/api/center/v1/me';

type SessionProbe = (signal: AbortSignal) => Promise<Response | null>;
const webSession: SessionProbe = (signal) =>
  apiResponse(SESSION_PROBE, {
    method: 'GET',
    tolerate401: true,
    inheritTenantScope: false,
    signal
  });
// A disappearing native bridge must not fall back to checking a browser cookie.
const nativeSession: SessionProbe = (signal) =>
  handleMobileNativeApiRequest('GET', SESSION_PROBE, signal);

let sessionCheck:
  { generation: number; probe: SessionProbe; expired: Promise<boolean> } | undefined;

/** Resource credentials can fail independently of the signed-in account. */
function confirmSessionExpiry(generation: number, probe: SessionProbe): Promise<boolean> {
  if (sessionCheck?.generation === generation && sessionCheck.probe === probe)
    return sessionCheck.expired;
  const expired: Promise<boolean> = withRequestDeadline(undefined, 5_000, async (signal) => {
    const response = await probe(signal);
    if (response?.status === 401) return !isMissingTenantContext(await parseBody(response));
    void response?.body?.cancel().catch(() => {});
    return false;
  })
    .catch(() => false)
    .finally(() => {
      if (sessionCheck?.expired === expired) sessionCheck = undefined;
    });
  sessionCheck = { generation, probe, expired };
  return expired;
}

// A late logout Set-Cookie would otherwise erase a newer login even if the
// client discards the response. Serialize cookie writes across same-origin tabs.
let cookieWrite: Promise<void> = Promise.resolve();
async function fetchWithSessionCookie(
  path: string,
  url: string,
  init: RequestInit,
  generation: number
): Promise<Response> {
  const management =
    path === '/api/v1/auth/management-session' &&
    (init.method === 'POST' || init.method === 'DELETE');
  if (
    !management &&
    (init.method !== 'POST' ||
      !/^\/api\/(?:center\/)?v1\/auth\/(?:logout|login|register|active|email-otp\/verify|[^/]+\/(?:callback|complete))$/.test(
        path
      ))
  )
    return observedFetch(url, init);
  const write = () => {
    if (management && (generation !== getSessionGeneration() || isSessionAttemptPending()))
      throw new DOMException('Session changed', 'AbortError');
    return withRequestDeadline(init.signal, path.endsWith('/logout') ? 15_000 : 30_000, (signal) =>
      observedFetch(url, { ...init, signal })
    );
  };
  if (typeof navigator !== 'undefined' && navigator.locks)
    return navigator.locks.request('keeco-session-cookie', write);
  // This queue cannot order a logout response against another tab's login.
  if (path.endsWith('/logout')) {
    const headers = new Headers(init.headers);
    headers.set('X-KeeCo-Logout', 'revoke-only');
    init.headers = headers;
  }
  const response = cookieWrite.then(write);
  cookieWrite = response.then(
    () => {},
    () => {}
  );
  return response;
}

let localSessionRecovery: Promise<Response> | undefined;
function restoreLocalSession(mode: string | null): Promise<Response> {
  // Only the trusted local pre-handler advertises this recovery. Share one
  // bootstrap across simultaneous expired requests; never use it for managed login.
  localSessionRecovery ??= withRequestDeadline(undefined, 15000, (signal) =>
    fetch(mode === 'local-host' ? '/api/v1/auth/local-host' : '/api/v1/auth/local-default', {
      signal,
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-keeco-local-bootstrap': '1' },
      body: '{}'
    })
  ).finally(() => {
    localSessionRecovery = undefined;
  });
  return localSessionRecovery;
}

/**
 * Typed fetch client for the platform control-plane. Every backend handler
 * returns JSON; list endpoints are wrapped as `{"data": [...]}` and single
 * resources are returned bare (see backend/internal/app/<domain>/handler.go). The
 * client unwraps neither here — callers do so via the resource endpoint
 * helpers so the wire shape stays explicit.
 */

export interface RequestOptions extends Omit<
  RequestInit,
  'body' | 'method' | 'signal' | 'headers'
> {
  /** Internal: semantic read helpers can recover from a brief transport outage. */
  signal?: AbortSignal | null | undefined;
  headers?: HeadersInit | undefined;
  recoverRead?: boolean;
  /** JSON-serializable request body; sent as application/json. */
  body?: unknown;
  rawBody?: BodyInit;
  /** Query parameters, appended to the path. */
  query?: Record<string, string | number | boolean | string[] | undefined | null>;
  /** Principal-owned APIs must not inherit a management route's tenant context. */
  inheritTenantScope?: boolean;
  /**
   * Skip the Authorization header (login is the only unauthenticated call).
   * Defaults to false — every other call carries the session token.
   */
  unauthenticated?: boolean | undefined;
  /**
   * When true, a 401 does not clear the session token. Used by /me probes
   * during bootstrap so an expired token doesn't wipe a half-initialized
   * session before the caller can react.
   */
  tolerate401?: boolean | undefined;
  /** Override the SPA identity for a single request without changing app state. */
  clientApp?: ClientApp;
  /** HTTP method. Control-plane commands default to POST; semantic reads use GET. */
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
}

/** Requests stay on the current origin; Edge and the development proxy own routing. */
export function apiBaseUrl(): string {
  return '';
}

export function apiURL(
  path: string,
  query?: RequestOptions['query'],
  tenantScope?: string | null
): string {
  const separator = path.indexOf('?');
  if (separator >= 0) {
    throw new ApiError(500, interfaceCopy('POST API 路径不得内嵌查询参数: {{v0}}', { v0: path }), {
      code: 'embedded_post_api_query',
      path
    });
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
      continue;
    }
    params.set(key, String(value));
  }
  if (tenantScope && path.startsWith('/api/v1/')) {
    params.set(TENANT_CONTEXT_QUERY, tenantScope);
  }
  const encoded = params.toString();
  return `${apiBaseUrl()}${path}${encoded ? `?${encoded}` : ''}`;
}

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Core request. Throws ApiError on any non-2xx response or network failure;
 * resolves to the parsed JSON body (typed by the caller) on success.
 */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const read =
    (options.method ??
      (options.body !== undefined || options.rawBody !== undefined ? 'POST' : 'GET')) === 'GET';
  const request = async (signal: RequestOptions['signal']) => {
    const res = await apiResponse(path, { ...options, signal });
    if (!res.ok) throw await apiErrorFromResponse(res);
    return (await parseBody(res)) as T;
  };
  // The read budget includes retries, local-session recovery and response parsing.
  // Commands may run longer; streaming callers use apiResponse and retain their
  // own lifecycle. A deadline never replays a command with an unknown outcome.
  try {
    return read
      ? await withRequestDeadline(options.signal, 30000, request)
      : await request(options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new ApiError(408, interfaceCopy('读取超时，请重试'), { code: 'request_timeout' });
    }
    throw error;
  }
}

/** Normalize a non-success response without assuming JSON or consuming a live SSE body. */
export async function apiErrorFromResponse(res: Response): Promise<ApiError> {
  const parsed = await parseBody(res);
  const fallback = publicHTTPErrorMessage(res.status);
  const message = shouldHideResponseBody(res.status, parsed)
    ? fallback
    : readErrorMessage(parsed, fallback);
  const error = new ApiError(res.status, message, parsed, {
    gatewayCode: res.headers.get('X-TL-Error-Code') ?? undefined,
    requestId: res.headers.get('X-Request-ID') ?? undefined
  });
  return isOutageResponse(res) || apiProblemBodyCode(parsed) === MOBILE_RUNTIME_NOT_READY
    ? markOutageError(error)
    : error;
}

const MOBILE_RUNTIME_NOT_READY = 'mobile_native_runtime_not_ready';

async function isMobileRuntimeOutage(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  const body: unknown = await res
    .clone()
    .json()
    .catch(() => null);
  return apiProblemBodyCode(body) === MOBILE_RUNTIME_NOT_READY;
}

setServiceProbe(() =>
  apiResponse('/platform-config.json', { method: 'GET', unauthenticated: true })
);

function publicHTTPErrorMessage(status: number): string {
  if (status === 502 || status === 503 || status === 504) {
    return interfaceCopy('服务暂时不可用，请稍后重试');
  }
  if (status >= 500) {
    return interfaceCopy('服务暂时异常，请稍后重试');
  }
  if (status === 401) return interfaceCopy('请先登录后再继续操作。');
  if (status === 403) return interfaceCopy('没有执行此操作的权限。');
  if (status === 404) return interfaceCopy('请求的内容不存在，请刷新后重试。');
  if (status === 409) return interfaceCopy('请求与当前状态冲突，请刷新后重试。');
  if (status === 429) return interfaceCopy('操作过于频繁，请稍后再试。');
  return interfaceCopy('请求失败 ({{v0}})', { v0: status });
}

function shouldHideResponseBody(status: number, body: unknown): boolean {
  if (status >= 500 && body && typeof body === 'object') {
    const problem = body as Record<string, unknown>;
    const error = typeof problem.error === 'string' ? problem.error : '';
    if (problem.code === 'internal_error' || /\[internal_error\]/i.test(error)) {
      return true;
    }
  }
  if (typeof body !== 'string') return false;
  // Reverse proxies and application servers commonly return HTML or plaintext
  // diagnostics for infrastructure failures. Keep that payload on ApiError.body
  // for diagnostics, but never promote it to user-visible copy.
  return status >= 500 || /<\s*(?:!doctype|html|head|body|title|h1)\b/i.test(body);
}

/** Issue an authenticated API request while leaving the response body available for streaming. */
export async function apiResponse(path: string, options: RequestOptions = {}): Promise<Response> {
  const generation = getSessionGeneration();
  // Destructure EVERY internal option (not only fetch-shaped ones): whatever
  // crosses into `rest` is spread verbatim into RequestInit, and stray
  // `unauthenticated`/`method` fields would become phantom fetch options.
  const {
    recoverRead,
    body,
    rawBody,
    query,
    inheritTenantScope = true,
    unauthenticated,
    tolerate401,
    clientApp,
    method: explicitMethod,
    headers,
    signal,
    ...rest
  } = options;
  const method = explicitMethod ?? (body !== undefined || rawBody !== undefined ? 'POST' : 'GET');
  let tenantScope: string | null = null;
  if (!unauthenticated && inheritTenantScope) {
    tenantScope = getActiveTenantScope();
  }
  const scopedQuery = { ...query };
  if (
    tenantScope &&
    typeof window !== 'undefined' &&
    /^\/(?:console|tenant)(?:\/|$)/.test(window.location.pathname) &&
    query?.scope !== 'own' &&
    scopedQuery.enterpriseId == null &&
    enterpriseAuthoringOperation(path) &&
    credentialAudienceFor(path, tenantScope) === 'management'
  ) {
    scopedQuery.enterpriseId = tenantScope;
  }
  // Tenant context rides only EXPLICIT GET reads — the pre-seam semantics.
  // An implicit GET (no method, no body) on /api/self or /api/center must not
  // start carrying tenantId just because the transport seam now runs first.
  if (explicitMethod === 'GET' && tenantScope && scopedQuery[TENANT_CONTEXT_QUERY] == null) {
    scopedQuery[TENANT_CONTEXT_QUERY] = tenantScope;
  }
  // Built BEFORE the native seam so both request paths send the SAME URL: a
  // mapped native route must see the caller's serialized query (stream cursors,
  // detail windows, list paging) — silently dropping it would quietly change
  // what the trusted host is asked for.
  const requestURL = apiURL(path, scopedQuery, tenantScope);
  // Both transports consume the JSON wire value. In particular, optional
  // undefined properties must not reach strict native schemas as extra keys.
  const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
  // Mobile trusted-host transport: inside the verified native container a
  // bounded set of API paths is answered by real native operations and every
  // unbacked path answers a typed 503 instead of a localhost fetch that has
  // no server. Without a carrier this returns null and the web/desktop path
  // below is byte-for-byte the previous behavior.
  const headerOverrides = new Headers(headers);
  const audience =
    headerOverrides.get('X-KeeCo-Credential-Audience') ??
    (query?.scope === 'own' ? 'use' : credentialAudienceFor(path, scopedQuery.enterpriseId));
  const managementHeaders = managementRequestHeaders(path, audience, scopedQuery.enterpriseId);
  const managementGeneration = getManagementGeneration();
  const nativeResponse = await handleMobileNativeApiRequest(
    method,
    requestURL,
    // The shared request options admit `signal: null` (fetch's own RequestInit
    // convention); the native seam takes a strict `AbortSignal | undefined`,
    // so normalize null to undefined instead of casting the wrong type away.
    options.signal ?? undefined,
    // JSON request body (when the caller set one): a MAPPED native operation
    // may consume it with its own strict payload validation; unmapped paths
    // never see it cross the bridge.
    body !== undefined
      ? serializedBody === undefined
        ? undefined
        : JSON.parse(serializedBody)
      : rawBody,
    headers
  );
  if (nativeResponse) {
    if (await isMobileRuntimeOutage(nativeResponse)) reportServiceOutage();
    else reportServiceReachable();
    const ownerCheck = method === 'GET' && (path === SESSION_PROBE || path === '/api/v1/me');
    await observeUnauthorized(
      nativeResponse,
      options,
      generation,
      ownerCheck ? undefined : nativeSession
    );
    return nativeResponse;
  }

  const init: RequestInit = {
    ...rest,
    ...(signal !== undefined ? { signal } : {}),
    method,
    // Control-plane responses are user/session scoped. Bypass the browser HTTP
    // cache so a previously cached permanent redirect cannot strand auth
    // bootstrap requests after the local development origin is restarted.
    cache: rest.cache ?? 'no-store',
    credentials: rest.credentials ?? 'include',
    headers: {
      Accept: 'application/json',
      // Presentation label only; independent credentials establish authority.
      [CLIENT_APP_HEADER]: clientApp ?? getClientApp(),
      'X-KeeCo-Credential-Audience': audience,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(headers instanceof Headers || Array.isArray(headers)
        ? Object.fromEntries(headerOverrides)
        : headers),
      ...managementHeaders
    }
  };

  if (body !== undefined) {
    if (serializedBody !== undefined) init.body = serializedBody;
  } else if (rawBody !== undefined) {
    init.body = rawBody;
  }

  let res: Response;
  try {
    res = recoverRead
      ? await fetchReadWithRecovery(requestURL, init)
      : await fetchWithSessionCookie(path, requestURL, init, generation);
    if (
      requiresLocalSession(res) &&
      generation === getSessionGeneration() &&
      !unauthenticated &&
      !tolerate401 &&
      path !== '/api/v1/auth/local-default' &&
      path !== '/api/v1/auth/local-host' &&
      !(typeof ReadableStream !== 'undefined' && rawBody instanceof ReadableStream)
    ) {
      const recovered = await restoreLocalSession(res.headers.get('x-keeco-local-auth'));
      init.signal?.throwIfAborted();
      // This particular 401 was returned before the business handler ran.
      // Replay once with the same body/idempotency key, never a failed model call.
      if (generation !== getSessionGeneration()) return res;
      if (recovered.ok) res = await observedFetch(requestURL, init);
      else if (recovered.status >= 500) res = recovered.clone();
    }
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw markOutageError(
      new ApiError(0, interfaceCopy('网络请求失败，请检查后端服务是否可用'), undefined)
    );
  }

  if (
    res.status === 403 &&
    new Headers(init.headers).get('X-KeeCo-Credential-Audience') === 'management'
  ) {
    const failure = await res
      .clone()
      .json()
      .catch(() => null);
    if (
      failure?.error?.code === 'management_session_required' &&
      generation === getSessionGeneration() &&
      managementGeneration === getManagementGeneration()
    )
      window.dispatchEvent(new Event(MANAGEMENT_SESSION_EXPIRED));
  }
  const directCheck =
    (method === 'GET' && requestURL === SESSION_PROBE) || requiresLocalSession(res);
  await observeUnauthorized(res, options, generation, directCheck ? undefined : webSession);
  return res;
}

function requiresLocalSession(res: Response): boolean {
  return res.status === 401 && res.headers.get('x-keeco-local-session') === 'required';
}

async function observeUnauthorized(
  res: Response,
  options: RequestOptions,
  generation: number,
  probe?: SessionProbe
): Promise<void> {
  if (res.status !== 401 || options.tolerate401 || options.unauthenticated) return;
  const parsed = await parseBody(res.clone());
  if (
    isMissingTenantContext(parsed) ||
    generation !== getSessionGeneration() ||
    isSessionAttemptPending()
  )
    return;
  if (probe) {
    if (!(await confirmSessionExpiry(generation, probe)) || generation !== getSessionGeneration())
      return;
  }
  const reason = classifyAuthChallenge();
  markSessionAbsent('expired');
  requestAuthChallenge(reason);
}

export function isMissingTenantContext(body: unknown): boolean {
  if (apiProblemBodyCode(body) === 'tenant_context_required') return true;
  return Boolean(
    body &&
    typeof body === 'object' &&
    'error' in body &&
    (body as Record<string, unknown>).error === 'tenant context required'
  );
}

/** Native GET resource read. */
export const apiQuery = <T>(path: string, options?: Omit<RequestOptions, 'body' | 'method'>) =>
  apiRequest<T>(path, { ...options, method: 'GET', recoverRead: true });

/** Semantic, cache-safe resource read backed by native GET. */
export const apiGet = <T>(path: string, options?: Omit<RequestOptions, 'body' | 'method'>) =>
  apiRequest<T>(path, { ...options, method: 'GET', recoverRead: true });

/** Create/action command helper backed by native POST. */
export const apiCommand = <T>(
  path: string,
  body?: unknown,
  options?: Omit<RequestOptions, 'body'>
) => apiRequest<T>(path, { ...options, method: 'POST', body });

/** Partial-update helper backed by native POST /update. */
export const apiUpdate = <T>(
  path: string,
  body?: unknown,
  options?: Omit<RequestOptions, 'body'>
) => apiRequest<T>(path, { ...options, method: 'POST', body });

/** Replacement/upsert helper backed by native POST /upsert. */
export const apiUpsert = <T>(
  path: string,
  body?: unknown,
  options?: Omit<RequestOptions, 'body'>
) => apiRequest<T>(path, { ...options, method: 'POST', body });

/** Removal helper backed by native POST /delete. */
export const apiRemove = <T>(path: string, options?: Omit<RequestOptions, 'body'>) =>
  apiRequest<T>(path, { ...options, method: 'POST' });
