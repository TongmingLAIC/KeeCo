import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Context } from '@keeco/cordis';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  A2AProtocolService,
  InMemoryA2AProtocolStore,
  defineA2AProtocolPlugin,
  sessionExecutionPrincipalOf,
  validateA2AProtocolConfig,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2APeerCredentialResolver,
  type A2APeerRegistry,
  type A2APublishedAgent,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';

/**
 * P25b plugin lifecycle over the official Cordis plugin contract: activation
 * with the dependency/resource matrix, refusal on missing REQUIRED ports
 * (no degraded anonymous mode), dispose semantics (stop admission, abort
 * plugin-owned work, wait for in-flight, close NOTHING borrowed), double
 * close safety, and retained-reference rejection after dispose.
 * Deterministic test doubles only; no real config, no credentials, no PG.
 */

const PRINCIPAL: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-plugin',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};

const authorization: A2AAuthorizationPort = {
  async authenticate() {
    return PRINCIPAL;
  },
  async authorize() {
    return { allowed: true };
  },
  executionPrincipalOf: sessionExecutionPrincipalOf
};

const AGENT: A2APublishedAgent = {
  agentKey: 'echo',
  name: 'Echo',
  description: 'plugin lifecycle agent',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echo', tags: ['test'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: ['test.echo'],
  agent: null
};

const agents: A2ACardSource = {
  async listPublishedAgents() {
    return [AGENT];
  }
};

const peers: A2APeerRegistry = {
  async getPeer() {
    return null;
  }
};

const credentials: A2APeerCredentialResolver = {
  async resolveHeaders() {
    throw new Error('no credentials in lifecycle tests');
  }
};

function makeRunStack(): { runService: AgentRunService; runStore: InMemoryRunStore } {
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'plugin-lifecycle-output', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'a2a-plugin-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  return { runService, runStore };
}

function fullDeps(): Parameters<typeof defineA2AProtocolPlugin>[0] & {
  protocolStore: InMemoryA2AProtocolStore;
} {
  const { runService, runStore } = makeRunStack();
  const protocolStore = new InMemoryA2AProtocolStore();
  return {
    agents,
    authorization,
    runService,
    runStore,
    protocolStore,
    peers,
    credentials
  };
}

const CONFIG = {
  baseUrl: 'http://127.0.0.1:1/a2a',
  blockingWaitMs: 100,
  pollIntervalMs: 10,
  requestTimeoutMs: 250,
  verifyListPageSize: 10,
  allowAnonymousCard: false
};

describe('P25b plugin config validation', () => {
  it('applies defaults for optional numeric fields', () => {
    const config = validateA2AProtocolConfig({ baseUrl: 'http://x/a2a' });
    expect(config.blockingWaitMs).toBe(30_000);
    expect(config.pollIntervalMs).toBe(50);
    expect(config.requestTimeoutMs).toBe(10_000);
    expect(config.verifyListPageSize).toBe(50);
    expect(config.allowAnonymousCard).toBe(false);
  });

  it('rejects non-URL and non-http(s) baseUrls', () => {
    expect(() => validateA2AProtocolConfig({ baseUrl: 'not a url' })).toThrow(/baseUrl/);
    expect(() => validateA2AProtocolConfig({ baseUrl: 'ftp://x/a2a' })).toThrow(/http/);
  });

  it('rejects out-of-range durations', () => {
    expect(() => validateA2AProtocolConfig({ baseUrl: 'http://x/a2a', pollIntervalMs: 0 })).toThrow(
      /pollIntervalMs/
    );
    expect(() =>
      validateA2AProtocolConfig({ baseUrl: 'http://x/a2a', requestTimeoutMs: 3_600_001 })
    ).toThrow(/requestTimeoutMs/);
  });
});

describe('P25b plugin: activation and refusal', () => {
  it('refuses activation when a REQUIRED dependency is missing (fail closed)', () => {
    const { runService, runStore } = makeRunStack();
    // Rest-destructuring a required key away widens the surviving OPTIONAL
    // properties to | undefined (rejected under exactOptionalPropertyTypes),
    // and an object literal omitting a required key is not assignable either —
    // statically true, which is exactly why the runtime gate exists for
    // untyped assembly. Each probe crosses the boundary via the compiler's
    // own suggested double conversion; the runtime refusal stays under test.
    type PluginDeps = Parameters<typeof defineA2AProtocolPlugin>[0];
    const withoutStore = {
      agents,
      authorization,
      runService,
      runStore,
      peers,
      credentials
    } as unknown as PluginDeps;
    expect(() => defineA2AProtocolPlugin(withoutStore, CONFIG)).toThrow(
      /refusing activation.*protocolStore/
    );
    const withoutAgents = {
      authorization,
      runService,
      runStore,
      protocolStore: new InMemoryA2AProtocolStore(),
      peers,
      credentials
    } as unknown as PluginDeps;
    expect(() => defineA2AProtocolPlugin(withoutAgents, CONFIG)).toThrow(
      /refusing activation.*agents/
    );
  });

  it('refuses activation when peers and credentials are not provided together', () => {
    const deps = fullDeps();
    const { credentials: _c, ...peersOnly } = deps;
    void _c;
    expect(() => defineA2AProtocolPlugin(peersOnly, CONFIG)).toThrow(/同时提供/);
  });

  it('activates through the official plugin entry and registers ctx.a2aProtocol', async () => {
    const cordis = new Context();
    const deps = fullDeps();
    const fiber = cordis.plugin(defineA2AProtocolPlugin(deps, CONFIG));
    await fiber;
    try {
      const service: A2AProtocolService = cordis.a2aProtocol;
      expect(service.hasOutbound()).toBe(true);
      await service.ready(); // published agents loaded
      expect(typeof service.httpHandler()).toBe('function');
    } finally {
      await fiber.dispose();
    }
  });

  it('runs inbound-only when no peer ports are provided; outbound getter fails explicitly', async () => {
    const cordis = new Context();
    const deps = fullDeps();
    const { peers: _p, credentials: _c, ...inboundOnly } = deps;
    void _p;
    void _c;
    const fiber = cordis.plugin(defineA2AProtocolPlugin(inboundOnly, CONFIG));
    await fiber;
    try {
      const service = cordis.a2aProtocol;
      expect(service.hasOutbound()).toBe(false);
      expect(() => service.outbound).toThrow(/出站未激活/);
    } finally {
      await fiber.dispose();
    }
  });

  it('a failing agents source rejects ready() but disposes safely (partial init failure)', async () => {
    const cordis = new Context();
    const deps = fullDeps();
    const brokenDeps = {
      ...deps,
      agents: {
        async listPublishedAgents() {
          throw new Error('publication port unavailable');
        }
      } satisfies A2ACardSource
    };
    const fiber = cordis.plugin(defineA2AProtocolPlugin(brokenDeps, CONFIG));
    await fiber;
    try {
      await expect(cordis.a2aProtocol.ready()).rejects.toThrow(/publication port unavailable/);
      // close() must still settle (it swallows the start rejection).
      await cordis.a2aProtocol.close();
      expect(cordis.a2aProtocol.inbound.isClosed()).toBe(true);
    } finally {
      await fiber.dispose();
    }
  });
});

describe('P25b plugin: dispose semantics', () => {
  it('dispose stops admission, rejects retained references, and closes NOTHING borrowed', async () => {
    const cordis = new Context();
    const deps = fullDeps();
    const fiber = cordis.plugin(defineA2AProtocolPlugin(deps, CONFIG));
    await fiber;
    const service = cordis.a2aProtocol;
    await service.ready();

    // Mount the bridge so admission-closed is observable over real HTTP.
    const server: Server = createServer(service.httpHandler());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await fiber.dispose(); // runs the registered a2a-protocol-cleanup effect
      expect(service.inbound.isClosed()).toBe(true);
      const res = await fetch(`http://127.0.0.1:${port}/a2a/echo/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'GetTask',
          params: { tenant: '', id: 'x' }
        })
      });
      expect(res.status).toBe(503); // ADMISSION_CLOSED at the bridge

      // Retained service references fail explicitly, never silently work.
      await expect(
        service.outbound.send({
          peerId: 'any',
          principal: PRINCIPAL,
          messageId: 'after-dispose',
          text: 'must refuse'
        })
      ).rejects.toMatchObject({ name: 'A2AOutboundClosedError' });

      // BORROWED resources stay alive for their owner: the run store and the
      // protocol store still answer after the plugin is gone.
      const runs = await deps.runStore.listRuns(
        { tenantId: 'tenant-a', workspaceId: 'ws-1' },
        { limit: 10 }
      );
      expect(Array.isArray(runs)).toBe(true);
      const snapshot = await deps.protocolStore.snapshot();
      expect(snapshot.inboundIntents).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('close() is idempotent (double close, then dispose, then close again)', async () => {
    const cordis = new Context();
    const deps = fullDeps();
    const fiber = cordis.plugin(defineA2AProtocolPlugin(deps, CONFIG));
    await fiber;
    const service = cordis.a2aProtocol;
    await service.ready();
    await service.close();
    await service.close(); // second call resolves the same closing promise
    await fiber.dispose(); // dispose after manual close must not throw
    await service.close(); // and the retained ref stays safely closed
    expect(service.inbound.isClosed()).toBe(true);
  });

  it('dispose WAITS for an in-flight outbound send and its ledger write (review-2 regression)', async () => {
    const cordis = new Context();
    // An approved peer whose wire answers through a slow controlled fetch:
    // 150ms of guaranteed in-flight window, then a synthetic (labeled) task
    // envelope — the point here is dispose TIMING, not wire semantics.
    const slowPeerFetch: typeof fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            task: {
              id: 'plugin-peer-task-1',
              contextId: 'plugin-peer-ctx-1',
              status: {
                state: 'TASK_STATE_COMPLETED',
                message: undefined,
                timestamp: new Date().toISOString()
              },
              artifacts: [],
              metadata: {},
              history: []
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const slowPeers: A2APeerRegistry = {
      async getPeer(peerId) {
        if (peerId !== 'peer-1') return null;
        return {
          peerId: 'peer-1',
          cardJson: {
            name: 'Slow Peer',
            description: 'dispose-timing probe peer',
            version: '1.0.0',
            supportedInterfaces: [
              {
                url: 'http://127.0.0.1:9/jsonrpc',
                protocolBinding: 'JSONRPC',
                tenant: '',
                protocolVersion: '1.0'
              }
            ],
            capabilities: {
              streaming: false,
              pushNotifications: false,
              extendedAgentCard: false,
              extensions: []
            },
            securitySchemes: {},
            securityRequirements: [],
            defaultInputModes: ['text/plain'],
            defaultOutputModes: ['text/plain'],
            skills: [],
            signatures: []
          },
          baseUrl: 'http://127.0.0.1:9',
          credentialRef: 'sealed-ref-plugin'
        };
      }
    };
    const slowCredentials: A2APeerCredentialResolver = {
      async resolveHeaders(request) {
        if (request.credentialRef !== 'sealed-ref-plugin')
          throw new Error('unknown credential ref');
        // P25b narrowing: the resolver receives trusted facts and must be
        // able to pin its decryption to peer + origin + caller scope.
        if (request.peerId !== 'peer-1') throw new Error('credential is peer-scoped');
        if (request.origin !== 'http://127.0.0.1:9') throw new Error('credential is origin-pinned');
        return { authorization: 'Bearer peer-token' };
      }
    };
    const deps = fullDeps();
    const fiber = cordis.plugin(
      defineA2AProtocolPlugin(
        { ...deps, peers: slowPeers, credentials: slowCredentials, fetchImpl: slowPeerFetch },
        CONFIG
      )
    );
    await fiber;
    const service = cordis.a2aProtocol;
    await service.ready();

    const order: string[] = [];
    const pending = service.outbound
      .send({
        peerId: 'peer-1',
        principal: PRINCIPAL,
        messageId: 'plugin-dispose-1',
        text: 'still on the wire when dispose begins'
      })
      .then((result) => {
        order.push('send-settled');
        return result;
      });
    // Observably in flight (the fetch sleeps 150ms from now).
    await new Promise((resolve) => setTimeout(resolve, 30));
    const disposing = fiber.dispose().then(() => {
      order.push('dispose-done');
    });
    await disposing;
    await pending;
    // THE regression: a voided teardown promise would let dispose finish
    // while the send (and its ledger write) were still in flight.
    expect(order).toEqual(['send-settled', 'dispose-done']);
    const settled = await pending;
    expect(['task', 'unknown']).toContain(settled.outcome);
    // The intent record landed BEFORE dispose resolved.
    const record = await deps.protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'plugin-dispose-1',
      scopeKey: 'tenant-a/ws-1/user/user-plugin'
    });
    expect(record).not.toBeNull();
    expect(record?.sendAttempts).toBe(1);
    expect(service.inbound.isClosed()).toBe(true);
  });
});
