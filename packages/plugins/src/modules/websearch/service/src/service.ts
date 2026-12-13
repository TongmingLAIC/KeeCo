import { newEntityId } from '@keeco/ids';
import { pageMetadata } from './page-metadata.js';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type {
  ACLPolicy,
  AuditEvent,
  AuditPort,
  AuthorizationOperation,
  FetchResponse,
  ProviderKind,
  ProviderStore,
  RatePort,
  SearchResponse,
  UsagePort,
  WebSearchUsageStatus,
  WebSearchActor,
  WebSearchAuthorization
} from './types.js';
import {
  openNetwork,
  TENANT_RATE_LIMIT_PER_MINUTE,
  USER_RATE_LIMIT_PER_MINUTE,
  WebSearchError
} from './types.js';
import { checkContent, cleanBody, parseTarget } from './security.js';
import { DNSAddressResolver, SafeWebTransport, type NetworkObservation } from './network.js';
import { parseSearchResults } from './providers.js';

export const searchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(8192),
  maxResults: z.number().int().optional()
});
export const fetchInputSchema = z.strictObject({
  url: z.string().trim().min(1).max(8192),
  maxBytes: z.number().int().optional()
});

export interface WebSearchOptions {
  store: ProviderStore | null;
  /** The deployment's search provider. */
  provider?: ProviderKind;
  /** Deployment-owned network exceptions; tenants have none. */
  network?: ACLPolicy;
  authorization: WebSearchAuthorization | null;
  audit: AuditPort | null;
  rate: RatePort | null;
  usage: UsagePort | null;
  /** Ownership transfers to this service; do not share a transport with unrelated services. */
  transport?: SafeWebTransport;
  /** Deployment-owned DNS servers; all resolved addresses still pass the transport ACL. */
  dnsServers?: readonly string[];
  /** Deployment-owned HTTP(S) proxy; target DNS belongs to the proxy. */
  proxyUrl?: string | undefined;
  proxyMode?: 'auto' | 'direct' | 'proxy' | undefined;
  noProxy?: string | undefined;
  maxConcurrent?: number;
  queueLimit?: number;
  timeoutMs?: number;
  now?: () => Date;
}
interface Waiter {
  start(): void;
  reject(error: Error): void;
}
export class WebSearchService {
  private readonly transport: SafeWebTransport;
  private readonly maxConcurrent: number;
  private readonly queueLimit: number;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly controllers = new Set<AbortController>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly queue: Waiter[] = [];
  private active = 0;
  private closed = false;
  private closing: Promise<void> | null = null;
  constructor(private readonly options: WebSearchOptions) {
    this.transport =
      options.transport ??
      new SafeWebTransport({
        resolver: new DNSAddressResolver(options.dnsServers),
        proxyUrl: options.proxyUrl,
        proxyMode: options.proxyMode,
        noProxy: options.noProxy
      });
    this.maxConcurrent = options.maxConcurrent ?? 8;
    this.queueLimit = options.queueLimit ?? 64;
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.now = options.now ?? (() => new Date());
    if (
      !Number.isInteger(this.maxConcurrent) ||
      this.maxConcurrent < 1 ||
      this.maxConcurrent > 64 ||
      !Number.isInteger(this.queueLimit) ||
      this.queueLimit < 0 ||
      this.queueLimit > 1024 ||
      !Number.isInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 30000
    )
      throw new Error('invalid WebSearch capacity');
  }
  private store(): ProviderStore {
    if (!this.options.store) throw new WebSearchError('unavailable');
    return this.options.store;
  }
  private audit(): AuditPort {
    if (!this.options.audit) throw new WebSearchError('unavailable');
    return this.options.audit;
  }
  private async authorize(
    actor: WebSearchActor,
    operation: AuthorizationOperation,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    if (
      !actor.tenantId ||
      !actor.workspaceId ||
      !actor.subject.id ||
      !['user', 'service'].includes(actor.subject.kind)
    )
      throw new WebSearchError('authentication_error');
    if (!this.options.authorization) throw new WebSearchError('unavailable');
    if (!(await this.options.authorization.authorize(actor, operation, signal)))
      throw new WebSearchError('policy_denied', 'not_authorized');
    signal.throwIfAborted();
  }
  private event(
    actor: WebSearchActor,
    action: string,
    payload: Record<string, unknown>,
    id = newEntityId()
  ): AuditEvent {
    return {
      id,
      tenantId: actor.tenantId,
      subject: { ...actor.subject },
      action,
      resourceId: actor.instanceId ?? actor.subject.id,
      at: this.now().toISOString(),
      payload
    };
  }
  private run<T>(work: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new WebSearchError('unavailable'));
    if (this.active >= this.maxConcurrent && this.queue.length >= this.queueLimit)
      return Promise.reject(new WebSearchError('queue_full'));
    const controller = new AbortController();
    this.controllers.add(controller);
    const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new WebSearchError('deadline_exceeded'));
    }, this.timeoutMs);
    const acquired = new Promise<void>((resolve, reject) => {
      let admitted = false;
      const onAbort = (): void => {
        if (admitted) return;
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        signal.removeEventListener('abort', onAbort);
        reject(new WebSearchError(timedOut ? 'deadline_exceeded' : 'cancelled'));
      };
      const waiter: Waiter = {
        start: () => {
          if (signal.aborted) {
            onAbort();
            return;
          }
          admitted = true;
          this.active += 1;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject
      };
      if (signal.aborted) onAbort();
      else if (this.active < this.maxConcurrent) waiter.start();
      else {
        this.queue.push(waiter);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    let ownsSlot = false;
    const task = acquired
      .then(async () => {
        ownsSlot = true;
        return work(signal);
      })
      .catch((error: unknown) => {
        if (signal.aborted) throw new WebSearchError(timedOut ? 'deadline_exceeded' : 'cancelled');
        if (error instanceof WebSearchError) throw error;
        throw new WebSearchError('unavailable');
      })
      .finally(() => {
        clearTimeout(timer);
        this.controllers.delete(controller);
        this.jobs.delete(task);
        if (ownsSlot) this.active -= 1;
        while (!this.closed && this.active < this.maxConcurrent && this.queue.length)
          this.queue.shift()!.start();
      });
    this.jobs.add(task);
    return task;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    this.closing = Promise.allSettled([this.transport.close(), ...this.jobs]).then(() => undefined);
    return this.closing;
  }
  search(
    actor: WebSearchActor,
    input: { query: string; maxResults?: number },
    signal?: AbortSignal
  ): Promise<SearchResponse> {
    const parsed = searchInputSchema.safeParse(input);
    if (!parsed.success) return Promise.reject(new WebSearchError('invalid_request'));
    const query = parsed.data.query;
    const max = Math.min(
      parsed.data.maxResults && parsed.data.maxResults > 0 ? parsed.data.maxResults : 5,
      20
    );
    return this.execute(
      actor,
      'search',
      query,
      async (current, active, observation) => {
        const provider = await this.store().provider(this.options.provider ?? 'duckduckgo');
        if (!provider) throw new WebSearchError('unavailable');
        if (!provider.enabled) throw new WebSearchError('upstream_error', 'provider_disabled');
        const url = parseTarget(provider.endpoint);
        if (url.search || url.hash) throw new WebSearchError('unavailable');
        url.searchParams.set('q', query);
        if (provider.kind === 'bing') {
          url.searchParams.set('format', 'rss');
        } else {
          url.searchParams.set('format', 'json');
          url.searchParams.set('no_html', '1');
          url.searchParams.set('skip_disambig', '1');
        }
        const providerPolicy = async (): Promise<ACLPolicy> => {
          const latestProvider = await this.store().provider(provider.kind);
          const latest = await current();
          if (!latestProvider?.enabled || latestProvider.endpoint !== provider.endpoint)
            throw new WebSearchError('policy_denied', 'provider_revoked');
          return latest;
        };
        const response = await this.transport.request({
          tenantId: actor.tenantId,
          url: url.href,
          policy: providerPolicy,
          signal: active,
          purpose: 'provider',
          observation,
          limit: Infinity,
          allowTruncation: false
        });
        await response.revalidate();
        if (response.statusCode < 200 || response.statusCode >= 300)
          throw new WebSearchError('upstream_error');
        return {
          result: {
            action: 'search' as const,
            query,
            results: parseSearchResults(provider.kind, response.body, query, max)
          },
          truncated: false,
          revalidate: response.revalidate
        };
      },
      signal
    );
  }
  fetch(
    actor: WebSearchActor,
    input: { url: string; maxBytes?: number },
    signal?: AbortSignal,
    constraints?: { authorizeUrl(url: string): void }
  ): Promise<FetchResponse> {
    const parsed = fetchInputSchema.safeParse(input);
    if (!parsed.success) return Promise.reject(new WebSearchError('invalid_request'));
    const url = parsed.data.url;
    const limit =
      parsed.data.maxBytes && parsed.data.maxBytes > 0 ? parsed.data.maxBytes : Infinity;
    return this.execute(
      actor,
      'fetch',
      url,
      async (current, active, observation) => {
        const response = await this.transport.request({
          tenantId: actor.tenantId,
          url,
          policy: current,
          signal: active,
          purpose: 'fetch',
          observation,
          limit,
          allowTruncation: true,
          redirects: true,
          ...(constraints ? { authorizeUrl: constraints.authorizeUrl } : {})
        });
        const text = new TextDecoder('utf-8').decode(response.body, { stream: response.truncated });
        const cleaned = cleanBody(text, response.contentType);
        return {
          result: {
            action: 'fetch' as const,
            result: {
              url,
              finalUrl: response.finalUrl,
              statusCode: response.statusCode,
              contentType: cleaned.contentType,
              body: cleaned.body,
              truncated: response.truncated || cleaned.truncated,
              ...(/html/i.test(response.contentType)
                ? { metadata: pageMetadata(text, response.finalUrl) }
                : {})
            }
          },
          truncated: response.truncated || cleaned.truncated,
          revalidate: response.revalidate
        };
      },
      signal
    );
  }
  private execute<T>(
    actor: WebSearchActor,
    action: 'search' | 'fetch',
    outboundText: string,
    work: (
      current: () => Promise<ACLPolicy>,
      signal: AbortSignal,
      observation: NetworkObservation
    ) => Promise<{ result: T; truncated: boolean; revalidate(): Promise<void> }>,
    parent?: AbortSignal
  ): Promise<T> {
    // Accepted here; queue wait is part of the tenant-visible duration, accounting writes are not.
    const acceptedAt = performance.now();
    return this.run(async (signal) => {
      await this.authorize(actor, action, signal);
      const audit = this.audit();
      const usage = this.options.usage;
      const rate = this.options.rate;
      if (!usage || !rate) throw new WebSearchError('unavailable');
      const id = newEntityId();
      const observation: NetworkObservation = { requestCount: 0, bytes: 0, sentBytes: 0 };
      let truncated = false;
      let verifyPublication: (() => Promise<void>) | undefined;
      let outcome: T | undefined;
      let failed: WebSearchError | null = null;
      try {
        for (const [subject, limit] of [
          [`websearch:${actor.subject.kind}:${actor.subject.id}`, USER_RATE_LIMIT_PER_MINUTE],
          ['websearch:tenant', TENANT_RATE_LIMIT_PER_MINUTE]
        ] as const) {
          const allowed = await rate
            .checkRequest({ tenantId: actor.tenantId, subject, limit, windowMs: 60000 })
            .then(
              (result) => result.allowed,
              () => {
                throw new WebSearchError('unavailable');
              }
            );
          if (!allowed) throw new WebSearchError('rate_limited');
        }
        signal.throwIfAborted();
        checkContent(outboundText);
        const current = async (): Promise<ACLPolicy> => {
          await this.authorize(actor, action, signal);
          return this.options.network ? structuredClone(this.options.network) : openNetwork();
        };
        const response = await work(current, signal, observation);
        truncated = response.truncated;
        verifyPublication = response.revalidate;
        await verifyPublication();
        await this.authorize(actor, action, signal);
        outcome = response.result;
      } catch (error) {
        failed = signal.aborted
          ? signal.reason instanceof WebSearchError
            ? signal.reason
            : new WebSearchError('cancelled')
          : error instanceof WebSearchError
            ? error
            : new WebSearchError('upstream_error');
      }
      const status: WebSearchUsageStatus = failed
        ? signal.aborted || failed.code === 'cancelled' || failed.code === 'deadline_exceeded'
          ? 'cancelled'
          : observation.requestCount === 0
            ? 'refused'
            : 'failed'
        : truncated
          ? 'truncated'
          : 'succeeded';
      const errorCode = failed?.code ?? null;
      const durationMs = Math.max(0, Math.round(performance.now() - acceptedAt));
      const payload = {
        action,
        allowed: failed === null,
        reason: failed?.reason ?? '',
        status,
        errorCode,
        ...observation,
        durationMs
      };
      // Mandatory durable outcome accounting; a broken sink cannot produce a successful response.
      await usage.record({
        id,
        tenantId: actor.tenantId,
        subject: actor.subject,
        action,
        success: status === 'succeeded' || status === 'truncated',
        status,
        errorCode,
        ...observation,
        durationMs,
        at: this.now().toISOString()
      });
      await audit.record(
        this.event(actor, `websearch.${action}.${failed ? 'denied' : 'allowed'}`, payload, id)
      );
      if (failed) throw failed;
      await verifyPublication?.();
      await this.authorize(actor, action, signal);
      return outcome as T;
    }, parent);
  }
}
