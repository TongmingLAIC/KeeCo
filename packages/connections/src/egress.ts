import { newEntityId } from '@keeco/ids';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { Obligation, OperationManifest } from '@keeco/contracts';
import type { AuthorizedFetch, ConnectorDefinition, ProviderDefinition } from './registry.js';

/**
 * 出站网关（§4.5）。只有 connections 调用；连接器拿到的是这里返回的
 * fetch。每次请求：
 *  1. 校验目标来源属于 `provider.endpoints.origins`；
 *  2. 禁止跨来源重定向（重定向逐跳核验来源）；
 *  3. 读取凭据并用 `injectCredential` 注入（默认 Bearer）；
 *  4. 收到 401 时经刷新协调器刷新一次（跨进程租约、比较凭据版本）后
 *     重试一次；
 *  5. 检查 `egress-check` 义务中的数据类别；
 *  6. 记录审计。
 */
export class EgressError extends Error {
  constructor(
    readonly code:
      | 'egress_origin_refused'
      | 'egress_redirect_refused'
      | 'egress_data_class_refused'
      | 'egress_request_failed'
      | 'egress_audit_failed',
    message: string
  ) {
    super(message);
    this.name = 'EgressError';
  }
}

export interface EgressAuditEntry {
  readonly eventId: string;
  readonly requestId: string;
  readonly exchangeId: string;
  readonly at: string;
  readonly tenantId: string;
  readonly connectionId: string | null;
  readonly activity:
    | 'agent-call'
    | 'application-read'
    | 'application-sync'
    | 'authentication'
    | 'refresh'
    | 'revocation';
  readonly activityId: string;
  readonly runId: string | null;
  readonly callId: string | null;
  readonly attemptId: string | null;
  readonly generation: number | null;
  readonly authorizationDecisionId: string | null;
  readonly providerId: string;
  readonly operationVersion: string;
  readonly operation: string;
  readonly method: string;
  readonly url: string;
  readonly status: number | null;
  readonly outcome: 'prepared' | 'response' | 'refreshed-retry' | 'refused' | 'network-error';
  readonly reason?: string;
}

export interface RefreshRequest {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly expectedRevision?: number;
  readonly signal?: AbortSignal;
}

/** 刷新协调器；跨进程租约与凭据版本比较由实现负责。 */
export interface EgressRefreshCoordinator {
  /** 返回刷新后的凭据；null 表示无法刷新（不再重试）。 */
  refresh(input: RefreshRequest): Promise<unknown | null>;
}

export interface EgressCredentialSource {
  read(): Promise<unknown>;
  readSnapshot?(): Promise<{
    credential: unknown;
    revision: number;
    authorizationDecisionId?: string;
  }>;
}

const catalogBase = Symbol('publicCatalogBase');

export interface EgressBindInput {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: ProviderDefinition;
  readonly operation: OperationManifest;
  readonly call: import('./registry.js').ConnectorCallAuthority;
  readonly obligations: readonly Obligation[];
  /** 连接器不可直接持有凭据；网关按此读取。 */
  readonly credential: EgressCredentialSource;
  readonly signal?: AbortSignal;
  readonly refresh?: EgressRefreshCoordinator | false;
  readonly activity?:
    'application-read' | 'application-sync' | 'authentication' | 'refresh' | 'revocation';
  readonly authorizationDecisionId?: string;
  /** Called at the actual network-send boundary, before fetch yields. */
  readonly markEffectStarted?: () => void;
  /** A hook swallowing an audit error cannot turn the enclosing invocation into success. */
  readonly onFailure?: (error: EgressError) => void;
  readonly [catalogBase]?: string;
}

const MAX_REDIRECTS = 5;

/** Preserve authority failures from repeat credential checks across network sanitization. */
class CredentialReadFailure extends Error {
  constructor(readonly original: unknown) {
    super('credential_read_failed');
  }
}

function originOf(url: string): string {
  return new URL(url).origin;
}

function defaultInject(credential: unknown, request: Request): Request {
  const token =
    typeof credential === 'string'
      ? credential
      : credential && typeof credential === 'object'
        ? String(
            (credential as Record<string, unknown>)['accessToken'] ??
              (credential as Record<string, unknown>)['access_token'] ??
              (credential as Record<string, unknown>)['token'] ??
              ''
          )
        : '';
  if (!token) return request;
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${token}`);
  return new Request(request, { headers });
}

declare module '@keeco/cordis' {
  interface Context {
    egress: EgressService;
  }
}

export class EgressService extends Service {
  private readonly ring: EgressAuditEntry[] = [];
  private readonly lifetime = new AbortController();
  private readonly refreshCoordinator: EgressRefreshCoordinator | undefined;
  private readonly auditSink: ((entry: EgressAuditEntry) => unknown | Promise<unknown>) | undefined;
  private readonly auditRequired: boolean;
  private readonly auditCapacity: number;

  constructor(
    ctx: Context,
    options: {
      refresh?: EgressRefreshCoordinator;
      auditSink?: (entry: EgressAuditEntry) => unknown | Promise<unknown>;
      auditRequired?: boolean;
      auditCapacity?: number;
    } = {}
  ) {
    super(ctx, 'egress');
    ctx.effect(() => () => this.lifetime.abort(new Error('egress_closed')));
    this.refreshCoordinator = options.refresh;
    this.auditSink = options.auditSink;
    this.auditRequired = options.auditRequired ?? false;
    this.auditCapacity = Math.max(1, options.auditCapacity ?? 500);
  }

  auditLog(): readonly EgressAuditEntry[] {
    return [...this.ring];
  }

  private async audit(entry: EgressAuditEntry, signal: AbortSignal): Promise<void> {
    this.ring.push(entry);
    if (this.ring.length > this.auditCapacity) this.ring.shift();
    try {
      if (this.auditRequired && !this.auditSink) throw new Error('audit_unavailable');
      if (!this.auditSink) return;
      signal.throwIfAborted();
      let stop: (() => void) | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => this.auditSink!(entry)),
          new Promise<never>((_, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            stop = () => signal.removeEventListener('abort', abort);
          })
        ]);
      } finally {
        stop?.();
      }
    } catch {
      // Closing an invocation may cancel a not-yet-sent request while its
      // prepared audit is pending. Preserve that cancellation; response-audit
      // failures after dispatch still remain mandatory audit failures.
      if (entry.outcome === 'prepared' && signal.aborted)
        throw new EgressError('egress_request_failed', '出站请求已停止');
      throw new EgressError('egress_audit_failed', '出站审计暂不可用');
    }
  }

  /** 签发一个只能访问提供方来源的 fetch；凭据对调用方不可见。 */
  bind(input: EgressBindInput): AuthorizedFetch {
    if (
      (input.call.runId === null) !==
        (input.activity === 'application-read' || input.activity === 'application-sync') ||
      (input.activity === 'application-sync' &&
        (!input.markEffectStarted ||
          !input.authorizationDecisionId ||
          !input.call.idempotencyKey ||
          input.operation.effect === 'none'))
    )
      throw new EgressError('egress_request_failed', '出站调用类型与审计依据不一致');
    const origins = input.provider.endpoints.origins.map((origin) => originOf(origin));
    for (const egressCheck of input.obligations) {
      if (egressCheck.kind !== 'egress-check') continue;
      const approved = new Set(egressCheck.dataClasses);
      const refused = input.operation.dataClasses.filter((klass) => !approved.has(klass));
      if (refused.length)
        throw new EgressError(
          'egress_data_class_refused',
          `操作的数据类别未获批准：${refused.join(', ')}`
        );
    }

    const dynamicOrigins = input.provider.hooks.connectionOrigins;
    const assertOrigin = (url: string, credential?: unknown): void => {
      const origin = originOf(url);
      const allowed = dynamicOrigins ? dynamicOrigins(credential).map(originOf) : origins;
      if (
        !allowed.includes(origin) ||
        (dynamicOrigins && origins.length > 0 && !origins.includes(origin))
      )
        throw new EgressError('egress_origin_refused', `目标来源不在提供方声明内：${origin}`);
    };

    const pending = new Set<Promise<Response>>();
    let accepting = true;
    const invocation = new AbortController();
    let auditFailure: EgressError | null = null;
    let authorityFailure: CredentialReadFailure | undefined;
    const catalog = input[catalogBase];
    const perform = async (
      inputUrl: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const base = catalog ? catalogRequest(catalog, inputUrl, init) : new Request(inputUrl, init);
      const requestId = newEntityId();
      const signals: AbortSignal[] = [
        AbortSignal.timeout(input.operation.timeoutMs),
        base.signal,
        this.lifetime.signal,
        invocation.signal
      ];
      if (input.signal) signals.push(input.signal);
      const signal = AbortSignal.any(signals);
      let usedRevision: number | undefined;
      let usedDecisionId = input.authorizationDecisionId ?? null;
      const coordinator =
        input.refresh === false ? undefined : (input.refresh ?? this.refreshCoordinator);
      const revalidate = async (): Promise<unknown> => {
        try {
          if (!input.credential.readSnapshot)
            return await waitForEgress(() => input.credential.read(), signal);
          const snapshot = await waitForEgress(() => input.credential.readSnapshot!(), signal);
          usedRevision = snapshot.revision;
          usedDecisionId = snapshot.authorizationDecisionId ?? usedDecisionId;
          return snapshot.credential;
        } catch (error) {
          throw new CredentialReadFailure(error);
        }
      };
      const emit = async (
        exchangeId: string,
        request: Request,
        outcome: EgressAuditEntry['outcome'],
        status: number | null,
        reason?: string
      ) => {
        const activity = input.activity ?? 'agent-call';
        await this.audit(
          {
            eventId: newEntityId(),
            requestId,
            exchangeId,
            at: new Date().toISOString(),
            tenantId: input.tenantId,
            connectionId:
              activity === 'authentication' && input.connectionId.startsWith('attempt:')
                ? null
                : input.connectionId,
            activity,
            activityId: input.call.callId,
            runId: activity === 'agent-call' ? input.call.runId : null,
            callId: activity === 'agent-call' ? input.call.callId : null,
            attemptId: input.call.attemptId ?? null,
            generation: input.call.generation ?? null,
            authorizationDecisionId: usedDecisionId,
            providerId: input.provider.id,
            operation: input.operation.id,
            operationVersion: input.operation.version,
            method: request.method,
            url: new URL(request.url).origin,
            status,
            outcome,
            ...(reason ? { reason } : {})
          },
          outcome === 'prepared' ? signal : AbortSignal.timeout(5_000)
        );
      };
      const inject = input.provider.hooks.injectCredential ?? defaultInject;
      const attempt = async (fallbackCredential?: unknown): Promise<Response> => {
        let current = new Request(base.clone(), { redirect: 'manual', signal });
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
          const exchangeId = newEntityId();
          signal.throwIfAborted();
          const originCredential = dynamicOrigins ? await revalidate() : undefined;
          try {
            assertOrigin(current.url, originCredential);
          } catch (error) {
            await emit(exchangeId, current, 'refused', null, 'origin_not_declared');
            throw error;
          }
          let prepared:
            | Awaited<ReturnType<NonNullable<ProviderDefinition['transport']>['prepare']>>
            | undefined;
          if (input.provider.transport) {
            try {
              prepared = await waitForEgress(
                () => input.provider.transport!.prepare(current.clone()),
                signal
              );
            } catch (error) {
              await emit(exchangeId, current, 'refused', null, 'transport_preparation_failed');
              throw error;
            }
          }
          await emit(exchangeId, current, 'prepared', null);
          // The durable prepared event is not permission to use a stale credential or run.
          const liveCredential = await revalidate();
          signal.throwIfAborted();
          const credential =
            !input.credential.readSnapshot && fallbackCredential !== undefined
              ? fallbackCredential
              : liveCredential;
          // Async transport preparation/audit may outlive the connection's original audience.
          if (dynamicOrigins) {
            try {
              assertOrigin(current.url, credential);
            } catch (error) {
              await emit(exchangeId, current, 'refused', null, 'connection_origin_changed');
              throw error;
            }
          }
          const request = new Request(inject(credential, current.clone()), {
            signal,
            redirect: 'manual'
          });
          if (originOf(request.url) !== originOf(current.url))
            throw new EgressError('egress_origin_refused', '凭据注入不能更改目标来源');
          signal.throwIfAborted();
          if (input.operation.effect !== 'none') input.markEffectStarted?.();
          let response: Response;
          try {
            response = await waitForEgress(async () => {
              const received = await (prepared ? prepared.send(request) : fetch(request));
              if (signal.aborted) {
                await received.body?.cancel().catch(() => undefined);
                signal.throwIfAborted();
              }
              return received;
            }, signal);
          } catch {
            await emit(exchangeId, current, 'network-error', null, 'network_failure');
            throw new EgressError('egress_request_failed', '外部服务请求失败');
          }
          try {
            // Receiving headers does not prove body consumption or business success.
            await emit(exchangeId, current, 'response', response.status);
          } catch (error) {
            await response.body?.cancel().catch(() => undefined);
            throw error;
          }
          if (
            catalog &&
            (response.redirected || (response.status >= 300 && response.status < 400))
          ) {
            await response.body?.cancel().catch(() => undefined);
            await emit(exchangeId, current, 'refused', response.status, 'catalog_redirect');
            throw new EgressError('egress_redirect_refused', '公开目录不允许重定向');
          }
          if (input.provider.redirectPolicy === 'manual') return response;
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            if (!location) return response;
            const next = new URL(location, current.url).toString();
            if (originOf(next) !== originOf(current.url)) {
              await response.body?.cancel();
              await emit(exchangeId, current, 'refused', response.status, 'cross-origin redirect');
              throw new EgressError('egress_redirect_refused', '不允许跨来源重定向');
            }
            await response.body?.cancel();
            const toGet =
              ((response.status === 301 || response.status === 302) && current.method === 'POST') ||
              (response.status === 303 && current.method !== 'GET' && current.method !== 'HEAD');
            const headers = new Headers(current.headers);
            if (toGet)
              for (const name of [
                'content-type',
                'content-length',
                'content-encoding',
                'content-language',
                'content-location'
              ])
                headers.delete(name);
            current = new Request(next, {
              method: toGet ? 'GET' : current.method,
              headers,
              body: toGet || !current.body ? null : await current.arrayBuffer(),
              redirect: 'manual',
              signal
            });
            continue;
          }
          return response;
        }
        throw new EgressError('egress_redirect_refused', '重定向次数过多');
      };
      try {
        const first = await attempt();
        // A declared effect does not prove that the remote operation can safely be replayed.
        if (first.status !== 401 || !coordinator || input.operation.effect !== 'none') return first;
        const expectedRevision = usedRevision;
        await revalidate();
        const refreshed = await waitForEgress(
          () =>
            coordinator.refresh({
              tenantId: input.tenantId,
              connectionId: input.connectionId,
              signal,
              ...(expectedRevision !== undefined ? { expectedRevision } : {})
            }),
          signal
        );
        if (refreshed === null) return first;
        await first.body?.cancel();
        return await attempt(refreshed);
      } catch (error) {
        if (error instanceof CredentialReadFailure) {
          // Catalog sync can fall back on a network failure, never on withdrawn authority.
          if (catalog) authorityFailure ??= error;
          throw error.original;
        }
        if (error instanceof EgressError) throw error;
        throw new EgressError('egress_request_failed', '外部服务请求失败');
      }
    };
    const fetchBound = (
      inputUrl: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const work = accepting
        ? perform(inputUrl, init)
        : Promise.reject(new EgressError('egress_request_failed', '连接调用已结束'));
      const task = work.catch((error: unknown) => {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') {
          auditFailure ??= error;
          input.onFailure?.(error);
        }
        throw error;
      });
      pending.add(task);
      void task.then(
        () => pending.delete(task),
        () => pending.delete(task)
      );
      return task;
    };

    const bound = fetchBound as AuthorizedFetch;
    Object.defineProperty(bound, 'boundOrigins', { value: origins });
    Object.defineProperty(bound, 'close', {
      value: () => {
        accepting = false;
        invocation.abort(new Error('egress_invocation_closed'));
      }
    });
    Object.defineProperty(bound, 'settle', {
      value: async () => {
        accepting = false;
        await Promise.allSettled([...pending]);
        if (auditFailure) throw auditFailure;
        if (authorityFailure) throw authorityFailure.original;
      }
    });
    return bound;
  }
}

function catalogRequest(base: string, url: string | URL | Request, init?: RequestInit): Request {
  const target = url instanceof Request ? url.url : String(url);
  const path = target.slice(base.length);
  if (
    !target.startsWith(base) ||
    !path.split('/').every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
  )
    throw new EgressError('egress_origin_refused', '目标路径不在公开目录内');
  if (init?.body != null) throw new EgressError('egress_request_failed', '公开目录请求不接受正文');
  const request = new Request(url, init);
  if (
    request.url !== target ||
    request.method !== 'GET' ||
    request.body ||
    request.credentials === 'include' ||
    !request.headers.keys().next().done
  )
    throw new EgressError('egress_request_failed', '公开目录只接受匿名 GET 请求');
  return new Request(target, {
    credentials: 'omit',
    redirect: 'manual',
    referrerPolicy: 'no-referrer',
    signal: request.signal
  });
}

export function bindPublicCatalogFetch<T = unknown>(
  egress: EgressService,
  source: NonNullable<ConnectorDefinition['publicCatalog']>,
  input: Pick<
    EgressBindInput,
    'tenantId' | 'connectionId' | 'provider' | 'call' | 'authorizationDecisionId' | 'onFailure'
  > & {
    readonly signal: AbortSignal;
    readonly validate: () => Promise<T>;
    readonly currentDecisionId?: (validation: T) => string;
    readonly operation?: OperationManifest;
    readonly obligations?: readonly Obligation[];
  }
): AuthorizedFetch {
  const base = URL.parse(source.baseUrl);
  if (
    !base ||
    base.protocol !== 'https:' ||
    source.baseUrl !== base.origin + base.pathname ||
    !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)+$/.test(base.pathname) ||
    typeof source.transport?.prepare !== 'function'
  )
    throw new EgressError('egress_origin_refused', '公开目录必须指定固定的 HTTPS 目录');
  const operation = input.operation ?? {
    id: 'public-catalog',
    title: '读取公开目录',
    version: '1.0.0',
    requiredScopes: [],
    dataClasses: [],
    resourceType: 'connection',
    inputSchema: {},
    timeoutMs: 20_000
  };
  const readSnapshot = async () => {
    const validation = await input.validate();
    const id = input.currentDecisionId?.(validation);
    return { credential: null, revision: 0, ...(id ? { authorizationDecisionId: id } : {}) };
  };
  return egress.bind({
    [catalogBase]: base.href,
    tenantId: input.tenantId,
    connectionId: input.connectionId,
    provider: {
      ...input.provider,
      endpoints: { origins: [base.origin] },
      hooks: {},
      transport: source.transport,
      redirectPolicy: 'manual'
    },
    operation: { ...operation, effect: 'none' },
    call: input.call,
    ...(input.call.runId === null ? { activity: 'application-read' } : {}),
    obligations: input.obligations ?? [],
    ...(input.authorizationDecisionId
      ? { authorizationDecisionId: input.authorizationDecisionId }
      : {}),
    ...(input.onFailure ? { onFailure: input.onFailure } : {}),
    credential: { read: async () => (await readSnapshot()).credential, readSnapshot },
    refresh: false,
    signal: input.signal
  });
}

/** 条目 `@keeco/connections/egress`（根作用域，required）。 */
export function createEgressPlugin(
  options: {
    refresh?: EgressRefreshCoordinator;
    auditSink?: (entry: EgressAuditEntry) => unknown | Promise<unknown>;
    auditRequired?: boolean;
    auditCapacity?: number;
  } = {}
): Plugin.Object {
  return {
    name: 'keeco-connections-egress',
    apply(ctx) {
      new EgressService(ctx, options);
    }
  };
}

/** Close the capability on every hook exit; failed hooks must not leave late network continuations. */
export async function runWithAuthorizedFetch<T>(
  fetch: AuthorizedFetch | readonly AuthorizedFetch[],
  work: () => Promise<T>
): Promise<T> {
  const channels = typeof fetch === 'function' ? [fetch] : fetch;
  try {
    const result = await work();
    await Promise.all(channels.map((channel) => channel.settle?.()));
    return result;
  } finally {
    for (const channel of channels) channel.close?.();
    await drainClosedChannels(channels);
  }
}

async function drainClosedChannels(channels: readonly AuthorizedFetch[]) {
  const results = await Promise.allSettled(channels.map((channel) => channel.settle?.()));
  for (const result of results)
    if (
      result.status === 'rejected' &&
      result.reason instanceof EgressError &&
      result.reason.code === 'egress_audit_failed'
    )
      throw result.reason;
}

/** Stop waiting for a dependency without allowing its late result to resume this request. */
async function waitForEgress<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
      new Promise<never>((_, reject) => {
        const abort = () => reject(new EgressError('egress_request_failed', '外部服务请求已停止'));
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
  }
}
