import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { AgentRunService, RunStore } from '@keeco/agent-runtime';
import type { A2AAuthorizationPort } from './authz.js';
import type { A2ACardSource } from './card.js';
import {
  A2AInboundService,
  type A2AInboundBudgets,
  type A2AInboundConfig,
  type A2ASessionProjection
} from './server.js';
import {
  A2AOutboundService,
  type A2AOutboundConfig,
  type A2APeerCredentialResolver,
  type A2APeerRegistry
} from './client.js';
import { createA2AHttpHandler } from './http.js';
import type { A2AProtocolStore } from './store.js';

/**
 * Official Cordis plugin entry for the A2A adapter.
 *
 * Dependency / resource matrix:
 *   BORROWED (owned elsewhere, never closed here):
 *     - ctx (root Context: bootstrap)              - AgentRunService
 *     - RunStore (agent-runtime)                   - A2AProtocolStore (memory or Pg pool owner)
 *     - A2AAuthorizationPort (server auth ports)   - A2ACardSource (published installs)
 *     - A2APeerRegistry / credential resolver (approved-peer registry)
 *   OWNED (created and released here):
 *     - A2AInboundService  (admission state, per-agent handlers, inflight registry)
 *     - A2AOutboundService (per-peer clients, abort controller)
 *
 * Missing a REQUIRED dependency refuses activation (throw) — there is no
 * degraded anonymous or no-auth mode. The outbound half activates only when
 * BOTH peer registry and credential resolver are present; without them the
 * inbound half still runs and requesting outbound fails explicitly.
 *
 * HTTP note: this plugin owns no sockets and no root process. The bootstrap
 * mounts httpHandler() on ITS HTTP server at /a2a/:agentKey/*.
 */

export interface A2AProtocolPluginConfig {
  /** Absolute URL of this deployment's A2A JSON-RPC endpoints (card interfaces). */
  readonly baseUrl: string;
  readonly blockingWaitMs: number;
  readonly pollIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly verifyListPageSize: number;
  /** Allow unauthenticated AgentCard reads (default false: fail closed). */
  readonly allowAnonymousCard: boolean;
  /**
   * T7 inbound abuse budgets (rate / recursion / run cost). Absent budgets
   * stay unbounded — the composition root decides the deployment defaults.
   */
  readonly budgets?: A2AInboundBudgets;
  /** App-owned dispatch pump, called after a durable accept (non-blocking). */
  readonly kickExecution?: () => void;
}

const DEFAULT_CONFIG: Omit<A2AProtocolPluginConfig, 'baseUrl'> = {
  blockingWaitMs: 30_000,
  pollIntervalMs: 50,
  requestTimeoutMs: 10_000,
  verifyListPageSize: 50,
  allowAnonymousCard: false
};

/** Hand-rolled validation (zod is deliberately not a dependency of this package). */
export function validateA2AProtocolConfig(input: {
  readonly baseUrl: string;
  readonly blockingWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly verifyListPageSize?: number;
  readonly allowAnonymousCard?: boolean;
  readonly budgets?: A2AInboundBudgets;
  readonly kickExecution?: () => void;
}): A2AProtocolPluginConfig {
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new Error(`a2a protocol config: baseUrl is not a valid URL: ${input.baseUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`a2a protocol config: baseUrl must be http(s), got ${url.protocol}`);
  type DurationField =
    'blockingWaitMs' | 'pollIntervalMs' | 'requestTimeoutMs' | 'verifyListPageSize';
  const positive = (name: DurationField, value: number | undefined): number => {
    if (value === undefined) return DEFAULT_CONFIG[name];
    if (!Number.isInteger(value) || value < 1 || value > 3_600_000)
      throw new Error(`a2a protocol config: ${name} must be an integer in [1, 3600000]`);
    return value;
  };
  const budgets = validateBudgets(input.budgets);
  return {
    baseUrl: input.baseUrl,
    blockingWaitMs: positive('blockingWaitMs', input.blockingWaitMs),
    pollIntervalMs: positive('pollIntervalMs', input.pollIntervalMs),
    requestTimeoutMs: positive('requestTimeoutMs', input.requestTimeoutMs),
    verifyListPageSize: positive('verifyListPageSize', input.verifyListPageSize),
    allowAnonymousCard: input.allowAnonymousCard ?? DEFAULT_CONFIG.allowAnonymousCard,
    ...(budgets !== undefined ? { budgets } : {}),
    ...(input.kickExecution !== undefined ? { kickExecution: input.kickExecution } : {})
  };
}

/**
 * T7 budget validation (hand-rolled like the rest): positive integers only —
 * maxSubmissionsPerWindow ∈ [1, 1e6], windowMs ∈ [1000, 86_400_000] (a
 * sub-second window would flap on clock granularity), maxDepth ∈ [0, 16]
 * (0 refuses any relayed message), runBudget parts inside the run-ledger
 * schema ranges. `undefined` (whole budgets object or runBudget) = unbounded.
 */
function validateBudgets(input: A2AInboundBudgets | undefined): A2AInboundBudgets | undefined {
  if (input === undefined) return undefined;
  const int = (name: string, value: number, min: number, max: number): number => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(
        `a2a protocol config: budgets.${name} must be an integer in [${min}, ${max}]`
      );
    return value;
  };
  const budgets: A2AInboundBudgets = {
    maxSubmissionsPerWindow: int(
      'maxSubmissionsPerWindow',
      input.maxSubmissionsPerWindow,
      1,
      1_000_000
    ),
    windowMs: int('windowMs', input.windowMs, 1000, 86_400_000),
    maxDepth: int('maxDepth', input.maxDepth, 0, 16)
  };
  if (input.runBudget === undefined) return budgets;
  return {
    ...budgets,
    runBudget: {
      maxCalls: int('runBudget.maxCalls', input.runBudget.maxCalls, 1, 1000),
      maxAttemptsPerCall: int(
        'runBudget.maxAttemptsPerCall',
        input.runBudget.maxAttemptsPerCall,
        1,
        10
      ),
      runDeadlineMs: int('runBudget.runDeadlineMs', input.runBudget.runDeadlineMs, 1000, 86_400_000)
    }
  };
}

export interface A2AProtocolPluginDeps {
  /** REQUIRED: published agents the cards are projected from. */
  readonly agents: A2ACardSource;
  /** REQUIRED: server auth ports; missing auth here means refusal, never anonymous. */
  readonly authorization: A2AAuthorizationPort;
  /** REQUIRED: the real run ledger service (submission, cancel). */
  readonly runService: AgentRunService;
  /**
   * B08 single-loop routing (I-12 either/or) after a durable inbound accept:
   * forwarded to the inbound service. 'bridge' → the orchestrator's DSH loop,
   * 'legacy' → the ledger loop, 'unrouted' → refused or awaiting a matching
   * execution owner. (Present in the app deps for a while but never
   * forwarded past this boundary — the gap closed with this field.)
   */
  readonly routeRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * US11 unified-Session projection for accepted peer tasks (child Run +
   * participant facts); forwarded to the inbound service. Absent keeps
   * legacy behavior.
   */
  readonly sessionProjection?: A2ASessionProjection | null;
  /** REQUIRED: run store for reads/events. */
  readonly runStore: RunStore;
  /** REQUIRED: protocol fact store (InMemoryA2AProtocolStore or SqlA2AProtocolStore). */
  readonly protocolStore: A2AProtocolStore;
  /** Outbound half needs BOTH peers and credentials; otherwise it stays off. */
  readonly peers?: A2APeerRegistry;
  readonly credentials?: A2APeerCredentialResolver;
  readonly now?: () => Date;
  /** App-provided outbound fetch (proxying/observability); default: global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export class A2AProtocolService extends Service {
  readonly inbound: A2AInboundService;
  private readonly outboundRef: A2AOutboundService | null;
  /** The port the HTTP bridge must share with the protocol handlers. */
  readonly authorization: A2AAuthorizationPort;
  private closing: Promise<void> | null = null;
  /** Resolves when the initial card projection loaded; rejects if it could
   * not (the composition root observes this — it must never stay unhandled). */
  readonly started: Promise<void>;

  constructor(
    ctx: Context,
    readonly config: A2AProtocolPluginConfig,
    deps: A2AProtocolPluginDeps
  ) {
    super(ctx, 'a2aProtocol');
    this.authorization = deps.authorization;
    const inboundConfig: A2AInboundConfig = {
      baseUrl: config.baseUrl,
      blockingWaitMs: config.blockingWaitMs,
      pollIntervalMs: config.pollIntervalMs,
      ...(config.budgets !== undefined ? { budgets: config.budgets } : {}),
      ...(config.kickExecution !== undefined ? { kickExecution: config.kickExecution } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {})
    };
    this.inbound = new A2AInboundService({
      agents: deps.agents,
      authorization: deps.authorization,
      runService: deps.runService,
      ...(deps.routeRun ? { routeRun: deps.routeRun } : {}),
      ...(deps.sessionProjection ? { sessionProjection: deps.sessionProjection } : {}),
      runStore: deps.runStore,
      protocolStore: deps.protocolStore,
      config: inboundConfig
    });
    this.outboundRef =
      deps.peers && deps.credentials
        ? new A2AOutboundService({
            peers: deps.peers,
            credentials: deps.credentials,
            authorization: deps.authorization,
            protocolStore: deps.protocolStore,
            config: this.outboundConfig(deps)
          })
        : null;
    this.started = this.inbound.start();
  }

  private outboundConfig(deps: A2AProtocolPluginDeps): A2AOutboundConfig {
    return {
      requestTimeoutMs: this.config.requestTimeoutMs,
      verifyListPageSize: this.config.verifyListPageSize,
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {})
    };
  }

  /** Resolves when published agents are loaded (card projection is ready). */
  ready(): Promise<void> {
    return this.started;
  }

  /** Outbound half; throws explicitly when the peer ports were not provided. */
  get outbound(): A2AOutboundService {
    if (!this.outboundRef)
      throw new Error('a2a protocol: outbound is inactive (peer registry or credentials missing)');
    return this.outboundRef;
  }

  hasOutbound(): boolean {
    return this.outboundRef !== null;
  }

  /**
   * Framework-free HTTP listener the BOOTSTRAP mounts at /a2a/:agentKey/*.
   * The plugin itself owns no server, port or process.
   */
  httpHandler(): (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse
  ) => void {
    return createA2AHttpHandler({
      inbound: this.inbound,
      authorization: this.authorization,
      ...(this.config.allowAnonymousCard ? { allowAnonymousCard: true } : {})
    });
  }

  /**
   * Dispose per the plugin contract: stop admission, abort plugin requests
   * and observations, wait for in-flight work — and close NOTHING that is
   * borrowed (run service, stores, pools). Idempotent.
   */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      await this.started.catch(() => undefined);
      await this.inbound.close();
      if (this.outboundRef) await this.outboundRef.close();
    })();
    return this.closing;
  }
}

declare module '@keeco/cordis' {
  interface Context {
    a2aProtocol: A2AProtocolService;
  }
}

/**
 * Factory (the plugin closes over deployment-provided ports). Config is
 * validated eagerly; a missing REQUIRED dependency throws here, refusing
 * activation before anything starts.
 */
export function defineA2AProtocolPlugin(
  deps: A2AProtocolPluginDeps,
  configInput: Parameters<typeof validateA2AProtocolConfig>[0]
): Plugin.Object<void> {
  const missing: string[] = [];
  if (!deps.agents) missing.push('agents');
  if (!deps.authorization) missing.push('authorization');
  if (!deps.runService) missing.push('runService');
  if (!deps.runStore) missing.push('runStore');
  if (!deps.protocolStore) missing.push('protocolStore');
  if (missing.length > 0)
    throw new Error(
      `a2a protocol plugin: refusing activation, missing deps: ${missing.join(', ')}`
    );
  if ((deps.peers === undefined) !== (deps.credentials === undefined))
    throw new Error(
      'a2a protocol plugin: peers and credentials must be provided together (outbound half)'
    );
  const config = validateA2AProtocolConfig(configInput);

  return {
    name: 'keeco-protocol-a2a',
    apply(ctx) {
      const service = new A2AProtocolService(ctx, config, deps);
      // The teardown RETURNS the close promise: Cordis disposal waits for the
      // owned resources (in-flight sends, ledger writes, streams) to actually
      // settle — a voided promise would let dispose finish early.
      ctx.effect(() => () => service.close(), 'a2a-protocol-cleanup');
    }
  };
}
