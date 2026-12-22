import { randomBytes } from 'node:crypto';
import { sha256Hex, computeDelegationProof } from './handshake.js';

/**
 * Args/results broker — WP10 remote-provider slice (design §14 companion).
 *
 * The node wire contract deliberately keeps args OUT of command envelopes
 * ("args ride references, not bytes"): envelopes stay small, digest-bound
 * and journal-dedupable while the payload travels a second authenticated
 * channel. This module is that channel:
 *
 *   control plane                     node process
 *   ─────────────                     ────────────
 *   BrokerStaging.stage(args)  ──GET /args/:invocationId──▶ NodeBrokerClient
 *   BrokerResultSink           ◀──PUT /results/:invocationId── (before the
 *                                                     executor returns, so
 *                                                     "settled ⇒ result
 *                                                     available" holds)
 *   NodeCapabilitiesCache      ◀──PUT /capabilities──────── (provider facts
 *                                                     from the node itself)
 *
 * Authentication is the SAME credential secret as the WS link, proved per
 * request by an HMAC over a canonical request material (method, path, body
 * digest, timestamp, nonce) — beyond-transport-TLS validation, mirroring the
 * envelope proof discipline. The HTTP binding lives in the API app; nothing
 * here speaks Fastify.
 *
 * Bounded by construction: staged args and published results carry a TTL and
 * are lazily swept; the route layer enforces body-size caps. Nothing here is
 * an execution authority — settlement still flows exclusively through the
 * node journal and receipts on the WS link.
 */

/** Canonical request material for the per-request broker HMAC. */
export function brokerRequestMaterial(input: {
  method: string;
  path: string;
  bodySha256: string;
  timestampMs: number;
  nonce: string;
}): string {
  return [
    'node-broker-v1',
    input.method.toUpperCase(),
    input.path,
    input.bodySha256,
    String(input.timestampMs),
    input.nonce
  ].join('\n');
}

/** Accepted clock skew for broker auth (±5 min, like the WS deadline slack). */
export const BROKER_AUTH_WINDOW_MS = 300_000;

// ---- control-plane side -------------------------------------------------------

export type BrokerStagedArgs =
  { status: 'hit'; args: unknown } | { status: 'miss' } | { status: 'digest_conflict' };

/**
 * Control-plane staging of dispatched args, keyed by invocation id and bound
 * to the envelope's args digest. Reads are idempotent (a node may re-GET
 * after a lost response); the digest binding makes a staged payload usable
 * for exactly one logical operation.
 */
export class BrokerStaging {
  private readonly entries = new Map<
    string,
    { argsDigest: string; args: unknown; expiresMs: number; nodeId?: string }
  >();

  constructor(
    private readonly ttlMs = 600_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  stage(input: { invocationId: string; argsDigest: string; args: unknown; nodeId?: string }): void {
    this.sweep();
    this.entries.set(input.invocationId, {
      argsDigest: input.argsDigest,
      args: input.args,
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      expiresMs: this.now() + this.ttlMs
    });
  }

  forNode(invocationId: string, nodeId: string): unknown | null {
    this.sweep();
    const entry = this.entries.get(invocationId);
    return entry?.nodeId === nodeId ? entry.args : null;
  }

  take(invocationId: string, argsDigest: string): BrokerStagedArgs {
    this.sweep();
    const entry = this.entries.get(invocationId);
    if (entry === undefined) return { status: 'miss' };
    if (entry.argsDigest !== argsDigest) return { status: 'digest_conflict' };
    return { status: 'hit', args: entry.args };
  }

  size(): number {
    this.sweep();
    return this.entries.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresMs <= now) this.entries.delete(id);
  }
}

export interface BrokerPublishedResult {
  readonly invocationId: string;
  readonly operationId: string | null;
  readonly result: unknown;
}

/**
 * Control-plane result sink: the node's payload answers (observations, tab
 * lists, receipts…) land here keyed by invocation id. A waiter may subscribe
 * before or after publication; publication is idempotent for an identical
 * body and refuses (keeping the FIRST result) on a conflicting rewrite — the
 * same invocation can never change its answer.
 */
export class BrokerResultSink {
  private readonly entries = new Map<
    string,
    { operationId: string | null; result: unknown; body: string; expiresMs: number }
  >();
  private readonly waiters = new Map<string, Array<(entry: BrokerPublishedResult) => void>>();

  constructor(
    private readonly ttlMs = 600_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  publish(input: { invocationId: string; operationId?: string; result: unknown }): {
    status: 'published' | 'conflict';
  } {
    this.sweep();
    const body = JSON.stringify(input.result);
    const existing = this.entries.get(input.invocationId);
    if (existing !== undefined) {
      // Idempotent retransmission of the same payload is fine; a DIFFERENT
      // payload for a settled invocation is a protocol violation — first
      // answer wins and the rewrite is refused.
      if (existing.body !== body || existing.operationId !== (input.operationId ?? null))
        return { status: 'conflict' };
      return { status: 'published' };
    }
    const entry = {
      operationId: input.operationId ?? null,
      result: input.result,
      body,
      expiresMs: this.now() + this.ttlMs
    };
    this.entries.set(input.invocationId, entry);
    const waiterList = this.waiters.get(input.invocationId);
    if (waiterList !== undefined) {
      this.waiters.delete(input.invocationId);
      for (const resolve of waiterList)
        resolve({
          invocationId: input.invocationId,
          operationId: entry.operationId,
          result: entry.result
        });
    }
    return { status: 'published' };
  }

  peek(invocationId: string): BrokerPublishedResult | null {
    this.sweep();
    const entry = this.entries.get(invocationId);
    if (entry === undefined) return null;
    return { invocationId, operationId: entry.operationId, result: entry.result };
  }

  awaitResult(input: {
    invocationId: string;
    timeoutMs: number;
  }): Promise<{ status: 'result'; entry: BrokerPublishedResult } | { status: 'timeout' }> {
    const immediate = this.peek(input.invocationId);
    if (immediate !== null) return Promise.resolve({ status: 'result', entry: immediate });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const waiterList = this.waiters.get(input.invocationId);
        if (waiterList !== undefined) {
          const remaining = waiterList.filter((entry) => entry !== deliver);
          if (remaining.length === 0) this.waiters.delete(input.invocationId);
          else this.waiters.set(input.invocationId, remaining);
        }
        resolve({ status: 'timeout' });
      }, input.timeoutMs);
      const deliver = (entry: BrokerPublishedResult): void => {
        clearTimeout(timer);
        resolve({ status: 'result', entry });
      };
      const waiterList = this.waiters.get(input.invocationId) ?? [];
      waiterList.push(deliver);
      this.waiters.set(input.invocationId, waiterList);
    });
  }

  size(): number {
    this.sweep();
    return this.entries.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresMs <= now) this.entries.delete(id);
  }
}

/** What a node reports about one provider it can serve (browser/computer). */
export interface NodeProviderReport {
  readonly providerId: string;
  readonly providerVersion: string;
  readonly available: boolean;
  readonly availabilityReason?: string;
  readonly attachRefs?: readonly string[];
  readonly modes?: readonly string[];
  /**
   * The provider's own describe() payload (ProviderCapabilities JSON),
   * verbatim from the node. The control-plane remote provider answers
   * describe() FROM HERE — a node that never pushed its facts is honestly
   * unavailable, never guessed from config.
   */
  readonly capabilities?: unknown;
}

export interface NodeCapabilitiesSnapshot {
  readonly nodeId: string;
  readonly receivedMs: number;
  readonly reports: readonly NodeProviderReport[];
}

/**
 * Provider facts as pushed by the node itself (PUT /capabilities). The
 * control-plane remote provider's describe() answers FROM HERE — never from
 * config guesses: a node that never pushed is unavailable, honestly.
 * Publication is scope-checked against the paired claims.
 */
export class NodeCapabilitiesCache {
  private readonly nodes = new Map<string, NodeCapabilitiesSnapshot>();

  constructor(
    private readonly ttlMs = 300_000,
    private readonly now: () => number = () => Date.now(),
    /**
     * Composition hook after an in-scope publication is accepted — where the
     * control plane registers its remote providers (one per reported alias)
     * the moment the node's own facts arrive.
     */
    private readonly onAccepted?: (nodeId: string, reports: readonly NodeProviderReport[]) => void
  ) {}

  publish(
    nodeId: string,
    report: { providers: readonly NodeProviderReport[] },
    scope?: { kinds: readonly string[]; providers: readonly string[] }
  ): { status: 'accepted' } | { status: 'out_of_scope'; detail: string } {
    if (scope !== undefined) {
      for (const provider of report.providers)
        if (!scope.providers.includes(provider.providerId))
          return {
            status: 'out_of_scope',
            detail: `provider ${provider.providerId} not in paired scope`
          };
    }
    this.nodes.set(nodeId, {
      nodeId,
      receivedMs: this.now(),
      reports: report.providers
    });
    this.onAccepted?.(nodeId, report.providers);
    return { status: 'accepted' };
  }

  snapshot(nodeId: string): NodeCapabilitiesSnapshot | null {
    const snapshot = this.nodes.get(nodeId);
    if (snapshot === undefined) return null;
    if (this.now() - snapshot.receivedMs > this.ttlMs) return null;
    return snapshot;
  }
}

// ---- node side ----------------------------------------------------------------

export type BrokerClientOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'miss' }
  | { status: 'refused'; detail: string }
  | { status: 'error'; detail: string };

export interface NodeBrokerClientOptions {
  /** http(s)://…/api/v1/interactions/node-broker — the control-plane broker base. */
  readonly baseUrl: string | URL;
  readonly nodeId: string;
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly nonce?: () => string;
  readonly timeoutMs?: number;
}

/**
 * Node-side broker client: fetch dispatched args, publish results and
 * provider-capability reports. Every request carries the per-request HMAC
 * over the canonical material under the SAME credential secret the WS link
 * uses — losing one channel never forges the other.
 */
export class NodeBrokerClient {
  private readonly options: Required<Pick<NodeBrokerClientOptions, 'timeoutMs'>> &
    NodeBrokerClientOptions;
  private readonly baseUrl: URL;

  constructor(options: NodeBrokerClientOptions) {
    this.options = {
      timeoutMs: 30_000,
      ...options,
      now: options.now ?? (() => Date.now()),
      nonce: options.nonce ?? (() => randomBytes(16).toString('hex')),
      fetchImpl: options.fetchImpl ?? fetch
    };
    this.baseUrl = new URL(options.baseUrl.toString());
  }

  /** GET the args staged for one invocation (idempotent; digest re-verified). */
  async getArgs(input: {
    invocationId: string;
    argsDigest: string;
  }): Promise<BrokerClientOutcome<{ args: unknown }>> {
    const path = this.pathOf('args', input.invocationId);
    // The digest rides as a query so the control plane can bind the read to
    // one staged payload; it is NOT part of the HMAC material (path only).
    const outcome = await this.request(
      'GET',
      `${path}?digest=${encodeURIComponent(input.argsDigest)}`,
      '',
      path
    );
    if (outcome.status !== 'ok') return outcome;
    const body = await bodyOf(outcome.value);
    if (typeof body !== 'object' || body === null)
      return { status: 'refused', detail: 'args payload malformed' };
    const staged = (body as { args?: unknown }).args;
    if (staged === undefined) return { status: 'refused', detail: 'args payload malformed' };
    if (sha256Hex(JSON.stringify(staged)) !== input.argsDigest)
      return { status: 'refused', detail: 'staged args digest mismatch' };
    return { status: 'ok', value: { args: staged } };
  }

  /** PUT the execution payload for one invocation — BEFORE settling. */
  async putResult(input: {
    invocationId: string;
    operationId?: string;
    result: unknown;
  }): Promise<BrokerClientOutcome<null>> {
    const path = this.pathOf('results', input.invocationId);
    const body = JSON.stringify({
      ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
      result: input.result
    });
    const outcome = await this.request('PUT', path, body);
    if (outcome.status !== 'ok') return outcome;
    return { status: 'ok', value: null };
  }

  /** PUT this node's provider facts (capabilities push). */
  async putCapabilities(input: {
    providers: readonly NodeProviderReport[];
  }): Promise<BrokerClientOutcome<null>> {
    const path = this.pathOf('capabilities', '');
    const body = JSON.stringify({ providers: input.providers });
    const outcome = await this.request('PUT', path, body);
    if (outcome.status !== 'ok') return outcome;
    return { status: 'ok', value: null };
  }

  async attachment(input: {
    invocationId: string;
    request: unknown;
  }): Promise<BrokerClientOutcome<unknown>> {
    const path = this.pathOf('attachments', input.invocationId);
    const outcome = await this.request('PUT', path, JSON.stringify(input.request));
    if (outcome.status !== 'ok') return outcome;
    return { status: 'ok', value: await bodyOf(outcome.value) };
  }

  private pathOf(kind: 'args' | 'results' | 'capabilities' | 'attachments', id: string): string {
    const base = this.baseUrl.pathname.replace(/\/+$/, '');
    return `${base}/${kind}${id === '' ? '' : '/' + encodeURIComponent(id)}`;
  }

  private async request(
    method: 'GET' | 'PUT',
    urlPath: string,
    body: string,
    /** HMAC material path (no query string); defaults to urlPath. */
    materialPath?: string
  ): Promise<BrokerClientOutcome<Response>> {
    const timestampMs = this.options.now!();
    const nonce = this.options.nonce!();
    const material = brokerRequestMaterial({
      method,
      path: materialPath ?? urlPath,
      bodySha256: sha256Hex(body),
      timestampMs,
      nonce
    });
    let response: Response;
    try {
      response = await this.options.fetchImpl!(this.baseUrl.origin + urlPath, {
        method,
        headers: {
          ...(method === 'PUT' ? { 'content-type': 'application/json' } : {}),
          'x-keeco-node': this.options.nodeId,
          'x-keeco-timestamp': String(timestampMs),
          'x-keeco-nonce': nonce,
          'x-keeco-proof': computeDelegationProof(this.options.secret, material)
        },
        ...(method === 'PUT' ? { body } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs)
      });
    } catch (error) {
      return { status: 'error', detail: (error as Error).message };
    }
    if (response.status === 404) return { status: 'miss' };
    if (response.status === 401 || response.status === 403)
      return { status: 'refused', detail: `broker auth refused (${response.status})` };
    if (response.status === 409) return { status: 'refused', detail: 'broker conflict' };
    if (!response.ok) return { status: 'error', detail: `broker http ${response.status}` };
    return { status: 'ok', value: response };
  }
}

function bodyOf(response: Response): unknown {
  // Only called on 2xx; a non-JSON body is treated as malformed by callers.
  return response.json().catch(() => null);
}
