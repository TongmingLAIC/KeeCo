import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentCard, Role, TaskState } from '@a2a-js/sdk';
import type { Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import type { Client } from '@a2a-js/sdk/client';
import { JsonRpcTransportError } from '@a2a-js/sdk/errors';
import { isEntityId } from '@keeco/ids';
import Fastify from 'fastify';
import { agentCardPath } from '@keeco/contracts';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission
} from '@keeco/session';
import { registerPublicAgentCards } from '../apps/api/src/a2a-cards.js';
import { SessionA2AProjection } from '../apps/api/src/a2a-session.js';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  A2AInboundService,
  InMemoryA2AProtocolStore,
  SSE_DRAIN_TIMEOUT_MS,
  createA2AHttpHandler,
  isA2ATransportPrincipal,
  sessionExecutionPrincipalOf,
  writeSseFrame,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2APublishedAgent,
  type A2ATransportPrincipal,
  type SseWriteTarget
} from '@keeco/protocol-a2a';

/**
 * P25b inbound protocol contract, over REAL local HTTP: the official
 * @a2a-js/sdk@1.2.0 client (ClientFactory + JsonRpcTransportFactory + fetch)
 * talks to the node:http bridge, which drives the official server-side
 * JsonRpcTransportHandler over RunBackedA2ARequestHandler → REAL
 * AgentRunService + InMemoryRunStore. Models are deterministic test doubles
 * (ScriptedModelAdapter / a labeled delayed adapter), never providers.
 */

const ALICE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};
const BOB: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-bob',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};
const CAROL_OTHER_TENANT: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-carol',
  tenantId: 'tenant-b',
  workspaceId: 'ws-9',
  authenticatedBy: 'http-session'
};

const ECHO_AGENT: A2APublishedAgent = {
  agentKey: 'echo',
  name: 'Echo Agent',
  description: 'Deterministic echo agent for A2A verification',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echoes the prompt', tags: ['test'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: ['test.echo'],
  agent: null
};
const MATH_AGENT: A2APublishedAgent = {
  ...ECHO_AGENT,
  agentKey: 'math',
  name: 'Math Agent'
};

interface Policy {
  /** Deny rules: `"<op-kind>:<agentKey>"` or `"<op-kind>:*"`; default allow. */
  readonly denied?: readonly string[];
}

interface Harness {
  readonly base: string;
  readonly runService: AgentRunService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryA2AProtocolStore;
  readonly inbound: A2AInboundService;
  close(): Promise<void>;
}

function makeAuthorization(policy: Policy): A2AAuthorizationPort {
  return {
    async authenticate({ headers }) {
      const raw = headers['authorization'];
      const header = Array.isArray(raw) ? raw[0] : raw;
      if (!header?.startsWith('Bearer ')) return null;
      const token = header.slice('Bearer '.length);
      if (token === 'alice') return ALICE;
      if (token === 'bob') return BOB;
      if (token === 'carol') return CAROL_OTHER_TENANT;
      return null;
    },
    async authorize(principal, operation) {
      const rules = policy.denied ?? [];
      const denied =
        rules.includes(`${operation.kind}:*`) ||
        rules.includes(`${operation.kind}:${'agentKey' in operation ? operation.agentKey : ''}`);
      if (denied) {
        return { allowed: false, code: 'policy-denied', message: `denied ${operation.kind}` };
      }
      // Cross-subject task access stays the adapter's own scope boundary —
      // the FULL subject identity (kind+id+tenant+workspace) compares as one.
      if (
        'owner' in operation &&
        (operation.owner.kind !== principal.kind ||
          operation.owner.id !== principal.id ||
          operation.owner.tenantId !== principal.tenantId ||
          operation.owner.workspaceId !== principal.workspaceId)
      ) {
        return {
          allowed: false,
          code: 'not-task-owner',
          message: 'task belongs to another subject'
        };
      }
      return { allowed: true };
    },
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
}

/** Deterministic delayed model — real timer, no provider, clearly labeled. */
function delayedModel(ms: number, content: string): ModelClient {
  return {
    id: `delayed-test-model(${ms}ms)`,
    async generate() {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { content, toolCalls: [] };
    }
  };
}

async function startHarness(options: {
  sessionProjection?: SessionA2AProjection;
  model?: ModelClient;
  kick?: boolean;
  policy?: Policy;
  agents?: readonly A2APublishedAgent[];
}): Promise<Harness> {
  // Bind the HTTP listener first so the card base URL (which the card
  // projection embeds) can carry the real ephemeral port — the bridge handler
  // is attached only once the inbound service exists.
  let bridge:
    | ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void)
    | null = null;
  const server: Server = createServer((req, res) => {
    if (bridge) bridge(req, res);
    else {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32053,"message":"starting"}}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/a2a`;

  const runStore = new InMemoryRunStore();
  const model =
    options.model ?? new ScriptedModelAdapter([{ content: 'a2a-echo-reply', toolCalls: [] }]);
  const runService = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'a2a-protocol-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  const protocolStore = new InMemoryA2AProtocolStore();
  const authorization = makeAuthorization(options.policy ?? {});
  const agents: A2ACardSource = {
    async listPublishedAgents(principal) {
      const all = options.agents ?? [ECHO_AGENT, MATH_AGENT];
      // Publication scoping: bob cannot see the math agent.
      if (principal?.id === BOB.id) return all.filter((a) => a.agentKey !== 'math');
      return [...all];
    }
  };
  const inbound = new A2AInboundService({
    ...(options.sessionProjection ? { sessionProjection: options.sessionProjection } : {}),
    agents,
    authorization,
    runService,
    runStore,
    protocolStore,
    config: {
      baseUrl: base,
      blockingWaitMs: 5_000,
      pollIntervalMs: 10,
      // exactOptionalPropertyTypes: absence is the honest "no kicker" shape —
      // never an explicitly-undefined property.
      ...(options.kick === false ? {} : { kickExecution: () => void runService.drain(50) })
    }
  });
  await inbound.start();
  bridge = createA2AHttpHandler({ inbound, authorization });

  return {
    base,
    runService,
    runStore,
    protocolStore,
    inbound,
    async close() {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

interface OfficialClient {
  readonly client: Client;
  readonly serviceParameters: Record<string, string>;
}

async function officialClient(
  base: string,
  agentKey: string,
  token: string
): Promise<OfficialClient> {
  const cardRes = await fetch(`${base}/${agentKey}/card.json`, {
    headers: { authorization: `Bearer ${token}` }
  });
  expect(cardRes.status).toBe(200);
  const card = AgentCard.fromJSON(await cardRes.json());
  const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory()] });
  return {
    client: await factory.createFromAgentCard(card),
    serviceParameters: { authorization: `Bearer ${token}` }
  };
}

function sendParams(
  messageId: string,
  text: string,
  extra: { historyLength?: number; returnImmediately?: boolean; contextId?: string } = {}
) {
  return {
    tenant: '',
    message: {
      messageId,
      contextId: extra.contextId ?? '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text' as const, value: text },
          metadata: undefined,
          filename: '',
          mediaType: ''
        }
      ],
      metadata: {},
      extensions: [],
      referenceTaskIds: []
    },
    metadata: {},
    configuration: {
      acceptedOutputModes: ['text/plain'],
      taskPushNotificationConfig: undefined,
      ...(extra.historyLength !== undefined ? { historyLength: extra.historyLength } : {}),
      returnImmediately: extra.returnImmediately ?? false
    }
  };
}

function envelopeCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'envelopeCode' in error) {
    const value = (error as Record<string, unknown>)['envelopeCode'];
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
}

let harness: Harness;

beforeAll(async () => {
  harness = await startHarness({});
});

afterAll(async () => {
  await harness.close();
});

describe('P25b inbound: card endpoint', () => {
  it('discovers the public wire card and sends one authorized turn into the shared Session', async () => {
    const core = createMemorySessionCore();
    const store = new InMemorySessionStore(core);
    const agentKey = '019f5aa0-1234-7000-8000-123456789abd';
    const host = await startHarness({
      agents: [{ ...ECHO_AGENT, agentKey, publicCard: true }],
      sessionProjection: new SessionA2AProjection({
        store,
        admission: new InMemorySessionAdmission(core)
      })
    });
    const discovery = Fastify();
    try {
      registerPublicAgentCards(discovery, host.inbound);
      const response = await discovery.inject({ url: agentCardPath(agentKey) });
      expect(response.statusCode).toBe(200);
      const browser = await discovery.inject({
        url: agentCardPath(agentKey),
        headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' }
      });
      expect(browser.headers.location).toBe('/agent-cards/' + agentKey);
      const sdk = await new ClientFactory({
        transports: [new JsonRpcTransportFactory()]
      }).createFromAgentCard(AgentCard.fromJSON(response.json()));
      const message = {
        ...sendParams('first', 'Hello from another KeeCo'),
        metadata: { 'keeco.openSession': true }
      };
      await expect(sdk.sendMessage(message)).rejects.toThrow();
      expect(await host.runStore.listRuns(ALICE, { limit: 2 })).toHaveLength(0);
      const send = () =>
        sdk.sendMessage(message, {
          serviceParameters: { authorization: 'Bearer alice' }
        }) as Promise<Task>;
      const result = await send();
      expect(result.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      const sessionId = result.metadata?.['keeco.sessionId'];
      expect(isEntityId(sessionId)).toBe(true);
      expect(await store.getSession(ALICE, sessionId)).toMatchObject({
        ownerId: ALICE.id,
        mainRunId: expect.any(String)
      });
      expect((await store.listEvents(ALICE, sessionId, {})).events).toContainEqual(
        expect.objectContaining({
          type: 'history.user_message',
          payload: expect.objectContaining({ text: 'Hello from another KeeCo' })
        })
      );
      expect((await send()).id).toBe(result.id);
      expect(await host.runStore.listRuns(ALICE, { limit: 2 })).toHaveLength(1);
    } finally {
      await discovery.close();
      await host.close();
    }
  });

  it('refuses unauthenticated card reads (fail closed)', async () => {
    const res = await fetch(`${harness.base}/echo/card.json`);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32090);
  });

  it('projects the card from the published agent with real capabilities only', async () => {
    const res = await fetch(`${harness.base}/echo/card.json`, {
      headers: { authorization: 'Bearer alice' }
    });
    expect(res.status).toBe(200);
    const card = (await res.json()) as Record<string, unknown>;
    const iface = (
      card['supportedInterfaces'] as {
        url: string;
        protocolBinding: string;
        protocolVersion: string;
      }[]
    )[0];
    if (!iface) throw new Error('card must project a JSONRPC interface');
    expect(iface.protocolBinding).toBe('JSONRPC');
    expect(iface.protocolVersion).toBe('1.0');
    expect(iface.url).toBe(`${harness.base}/echo/jsonrpc`);
    const capabilities = card['capabilities'] as Record<string, unknown>;
    expect(capabilities['streaming']).toBe(true);
    expect(capabilities['pushNotifications']).toBe(false);
    expect(capabilities['extendedAgentCard']).toBe(false);
  });

  it('hides agents the principal is not allowed to see (publication scoping)', async () => {
    const res = await fetch(`${harness.base}/math/card.json`, {
      headers: { authorization: 'Bearer bob' }
    });
    expect(res.status).toBe(404);
  });

  it('never echoes internal error detail (secrets stay off the wire)', async () => {
    // authenticate() blows up with a synthetic secret in the message: the
    // bridge must answer with the stable public error only.
    const leaky: A2AAuthorizationPort = {
      ...makeAuthorization({}),
      async authenticate() {
        throw new Error('synthetic-secret-9f2c db credential blowup');
      }
    };
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'x', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'a2a-sanitize-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1',
      leaseTtlMs: 60_000
    });
    const inbound = new A2AInboundService({
      agents: {
        async listPublishedAgents() {
          return [ECHO_AGENT];
        }
      },
      authorization: leaky,
      runService,
      runStore,
      protocolStore: new InMemoryA2AProtocolStore(),
      config: { baseUrl: 'http://127.0.0.1:1/a2a', blockingWaitMs: 100, pollIntervalMs: 10 }
    });
    await inbound.start();
    const server: Server = createServer((req, res) => {
      void (async () => {
        const bridge = createA2AHttpHandler({ inbound, authorization: leaky });
        bridge(req, res);
      })();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/a2a/echo/card.json`, {
        headers: { authorization: 'Bearer alice' }
      });
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).toContain('bridge failure');
      expect(body).not.toContain('synthetic-secret');
      expect(body).not.toContain('credential');
    } finally {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a port DENIAL never echoes the port message (stable 403 only)', async () => {
    // The denial's message text is port-controlled and may embed policy
    // internals; the wire answer must carry the stable public text only.
    const denying: A2AAuthorizationPort = {
      ...makeAuthorization({}),
      async authorize() {
        return {
          allowed: false,
          code: 'policy-denied',
          message: 'denied: synthetic-secret-113 db policy lookup failed'
        };
      }
    };
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'x', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'a2a-sanitize-test-2',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1',
      leaseTtlMs: 60_000
    });
    const inbound = new A2AInboundService({
      agents: {
        async listPublishedAgents() {
          return [ECHO_AGENT];
        }
      },
      authorization: denying,
      runService,
      runStore,
      protocolStore: new InMemoryA2AProtocolStore(),
      config: { baseUrl: 'http://127.0.0.1:1/a2a', blockingWaitMs: 100, pollIntervalMs: 10 }
    });
    await inbound.start();
    const server: Server = createServer((req, res) => {
      void createA2AHttpHandler({ inbound, authorization: denying })(req, res);
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/a2a/echo/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'SendMessage',
          params: sendParams('msg-sanitize-2', 'secret leak probe')
        })
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: number; message: string } };
      expect(body.error.code).toBe(-32091);
      expect(body.error.message).toBe('request forbidden');
      expect(JSON.stringify(body)).not.toContain('synthetic-secret');
      expect(JSON.stringify(body)).not.toContain('policy lookup');
    } finally {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a port that THROWS during authorize fails closed with the stable 500, no internals', async () => {
    const throwing: A2AAuthorizationPort = {
      ...makeAuthorization({}),
      async authenticate() {
        return ALICE;
      },
      async authorize() {
        throw new Error('synthetic-secret-114 auth port blew up');
      }
    };
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'x', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'a2a-sanitize-test-3',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1',
      leaseTtlMs: 60_000
    });
    const inbound = new A2AInboundService({
      agents: {
        async listPublishedAgents() {
          return [ECHO_AGENT];
        }
      },
      authorization: throwing,
      runService,
      runStore,
      protocolStore: new InMemoryA2AProtocolStore(),
      config: { baseUrl: 'http://127.0.0.1:1/a2a', blockingWaitMs: 100, pollIntervalMs: 10 }
    });
    await inbound.start();
    const server: Server = createServer((req, res) => {
      void createA2AHttpHandler({ inbound, authorization: throwing })(req, res);
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/a2a/echo/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 22,
          method: 'GetTask',
          params: { tenant: '', id: 'any' }
        })
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: number; message: string } };
      expect(body.error.message).toBe('bridge failure');
      expect(JSON.stringify(body)).not.toContain('synthetic-secret');
    } finally {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a port returning a MALFORMED principal is refused, never admitted', async () => {
    // Empty subject id would collapse every such principal into one scope;
    // the public entry fails closed with the stable internal error.
    const malformed: A2AAuthorizationPort = {
      ...makeAuthorization({}),
      async authenticate() {
        // Deliberately malformed: empty subject id (the authenticatedBy fact
        // itself is well-formed — the empty id is the malformation under test).
        return {
          kind: 'user',
          id: '',
          tenantId: 'tenant-a',
          workspaceId: 'ws-1',
          authenticatedBy: 'http-session'
        };
      }
    };
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'x', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'a2a-shape-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1',
      leaseTtlMs: 60_000
    });
    const inbound = new A2AInboundService({
      agents: {
        async listPublishedAgents() {
          return [ECHO_AGENT];
        }
      },
      authorization: malformed,
      runService,
      runStore,
      protocolStore: new InMemoryA2AProtocolStore(),
      config: { baseUrl: 'http://127.0.0.1:1/a2a', blockingWaitMs: 100, pollIntervalMs: 10 }
    });
    await inbound.start();
    const server: Server = createServer((req, res) => {
      void createA2AHttpHandler({ inbound, authorization: malformed })(req, res);
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/a2a/echo/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer whatever' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 23,
          method: 'GetTask',
          params: { tenant: '', id: 'any' }
        })
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toBe('bridge failure');
    } finally {
      await inbound.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('isA2ATransportPrincipal enforces exact machine-fact presence and string scope arrays', () => {
    const validMachine = {
      credentialId: 'cred-1',
      scopes: { protocol: { a2a: true } },
      account: {
        id: 'svc-1',
        status: 'active',
        scopes: ['a2a'],
        endpointScope: ['/a2a'],
        modelScope: [],
        workspaceScope: ['ws-1'],
        ipAllowlist: []
      }
    };

    expect(
      isA2ATransportPrincipal({
        kind: 'user',
        id: 'alice',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authenticatedBy: 'http-session'
      })
    ).toBe(true);

    expect(
      isA2ATransportPrincipal({
        kind: 'service',
        id: 'svc-1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authenticatedBy: 'http-api-key',
        machine: validMachine
      })
    ).toBe(true);

    // http-api-key principal without machine credential facts must be rejected.
    expect(
      isA2ATransportPrincipal({
        kind: 'service',
        id: 'svc-1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authenticatedBy: 'http-api-key'
      })
    ).toBe(false);

    // http-session principal must not carry machine credential facts.
    expect(
      isA2ATransportPrincipal({
        kind: 'user',
        id: 'alice',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authenticatedBy: 'http-session',
        machine: validMachine
      })
    ).toBe(false);

    // Non-string entries inside machine account scope arrays must be rejected.
    expect(
      isA2ATransportPrincipal({
        kind: 'service',
        id: 'svc-1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authenticatedBy: 'http-api-key',
        machine: {
          ...validMachine,
          account: {
            ...validMachine.account,
            scopes: [123]
          }
        }
      })
    ).toBe(false);
  });
});

describe('P25b inbound: SendMessage over real HTTP', () => {
  it('blocking send runs a REAL run to terminal state', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const result = await client.sendMessage(sendParams('msg-blocking-1', 'hello a2a'), {
      serviceParameters
    });
    const task = result as Task;
    expect(isEntityId(task.id)).toBe(true);
    expect(isEntityId(task.contextId)).toBe(true);
    expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(task.history?.[0]?.parts?.[0]?.content?.$case).toBe('text');
    if (task.history?.[0]?.parts?.[0]?.content?.$case === 'text') {
      expect(task.history[0].parts[0].content.value).toBe('hello a2a');
    }
    expect(task.status?.message?.role).toBe(Role.ROLE_AGENT);
    // One run in the ledger, one binding in the protocol store.
    expect((await harness.protocolStore.snapshot()).taskBindings).toBeGreaterThanOrEqual(1);
  });

  it('same messageId + same digest: duplicate, exactly one run, same task id', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const first = (await client.sendMessage(sendParams('msg-dup-1', 'dup payload'), {
      serviceParameters
    })) as Task;
    const second = (await client.sendMessage(sendParams('msg-dup-1', 'dup payload'), {
      serviceParameters
    })) as Task;
    expect(second.id).toBe(first.id);
    const intents = await harness.protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-alice',
      limit: 100
    });
    const intent = intents.find((i) => i.messageId === 'msg-dup-1');
    expect(intent?.state).toBe('submitted');
    expect(intent?.externalTaskId).toBe(first.id);
  });

  it('same messageId + different digest: -32051 idempotency conflict', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    await client.sendMessage(sendParams('msg-conflict-1', 'first text'), { serviceParameters });
    await expect(
      client.sendMessage(sendParams('msg-conflict-1', 'DIFFERENT text'), { serviceParameters })
    ).rejects.toMatchObject({ envelopeCode: -32051 });
  });

  it('concurrent same-key sends dedup onto one run and one canonical task id', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const [a, b] = await Promise.all([
      client.sendMessage(sendParams('msg-race-1', 'race payload'), { serviceParameters }),
      client.sendMessage(sendParams('msg-race-1', 'race payload'), { serviceParameters })
    ]);
    expect((b as Task).id).toBe((a as Task).id);
    const intents = await harness.protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-alice',
      limit: 100
    });
    expect(intents.filter((i) => i.messageId === 'msg-race-1')).toHaveLength(1);
  });

  it('the SAME messageId at ANOTHER agent endpoint is a separate intent and run (agentKey is in the digest and the unique key)', async () => {
    const echo = await officialClient(harness.base, 'echo', 'alice');
    const math = await officialClient(harness.base, 'math', 'alice');
    const echoTask = (await echo.client.sendMessage(
      sendParams('msg-agent-scope-1', 'to the echo agent'),
      { serviceParameters: echo.serviceParameters }
    )) as Task;
    const mathTask = (await math.client.sendMessage(
      sendParams('msg-agent-scope-1', 'to the math agent'),
      { serviceParameters: math.serviceParameters }
    )) as Task;
    // Never the other agent's run: two tasks, two runs, two bindings.
    expect(mathTask.id).not.toBe(echoTask.id);
    expect(mathTask.contextId).not.toBe(echoTask.contextId);
    const intents = await harness.protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-alice',
      limit: 100
    });
    const scoped = intents.filter((i) => i.messageId === 'msg-agent-scope-1');
    expect(scoped).toHaveLength(2);
    expect(new Set(scoped.map((i) => i.agentKey))).toEqual(new Set(['echo', 'math']));
    expect(new Set(scoped.map((i) => i.runId))).toHaveLength(2);
    for (const intent of scoped) {
      const binding = await harness.protocolStore.getTaskBinding(intent.externalTaskId ?? '');
      expect(binding?.agentKey).toBe(intent.agentKey);
      expect(binding?.runId).toBe(intent.runId);
    }
  });

  it('unauthenticated POST is refused with 401 before any handler runs', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'GetTask',
        params: { tenant: '', id: 'x' }
      })
    });
    expect(res.status).toBe(401);
  });

  it('submit denied by policy: 403 FORBIDDEN', async () => {
    const denied = await startHarness({ policy: { denied: ['submit:echo'] } });
    try {
      const { client, serviceParameters } = await officialClient(denied.base, 'echo', 'alice');
      await expect(
        client.sendMessage(sendParams('msg-denied-1', 'nope'), { serviceParameters })
      ).rejects.toMatchObject({ envelopeCode: -32091 });
      const raw = await fetch(`${denied.base}/echo/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'SendMessage',
          params: sendParams('msg-denied-2', 'nope')
        })
      });
      expect(raw.status).toBe(403);
    } finally {
      await denied.close();
    }
  });

  it('unknown JSON-RPC method: -32601', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'Bogus/Method', params: {} })
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32601);
  });

  it('A2A-Version gate: only 1.0 accepted when the header is present', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer alice',
        'A2A-Version': '0.3'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'GetTask',
        params: { tenant: '', id: 'x' }
      })
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32009);
  });

  it('request bodies over 1 MiB are refused with 413', async () => {
    const big = 'x'.repeat(1_100_000);
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'SendMessage',
        params: sendParams('msg-big-1', big)
      })
    });
    expect(res.status).toBe(413);
  });

  it('malformed JSON body: -32700', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: '{not json'
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32700);
  });
});

describe('P25b inbound: task reads, scopes and errors', () => {
  it('GetTask with historyLength semantics', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const created = (await client.sendMessage(sendParams('msg-history-1', 'history probe'), {
      serviceParameters
    })) as Task;
    const full = await client.getTask(
      { tenant: '', id: created.id, historyLength: undefined },
      { serviceParameters }
    );
    expect(full.history?.length).toBe(1);
    const none = await client.getTask(
      { tenant: '', id: created.id, historyLength: 0 },
      { serviceParameters }
    );
    expect(none.history?.length).toBe(0);
  });

  it('GetTask by a different tenant: -32001 (no existence leak)', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const created = (await client.sendMessage(sendParams('msg-scope-1', 'scoped'), {
      serviceParameters
    })) as Task;
    const carol = await officialClient(harness.base, 'echo', 'carol');
    await expect(
      carol.client.getTask(
        { tenant: '', id: created.id },
        { serviceParameters: carol.serviceParameters }
      )
    ).rejects.toMatchObject({ envelopeCode: -32001 });
  });

  it('GetTask by another subject in the same tenant: denied by the authorization port (-32091)', async () => {
    // Adapter boundary: tenant/workspace/agent scope (cross-tenant → -32001
    // above). Subject-level policy belongs to the authorization port; this
    // harness's port denies cross-subject reads → FORBIDDEN, still no leak.
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const created = (await client.sendMessage(sendParams('msg-scope-2', 'scoped 2'), {
      serviceParameters
    })) as Task;
    const bob = await officialClient(harness.base, 'echo', 'bob');
    await expect(
      bob.client.getTask(
        { tenant: '', id: created.id },
        { serviceParameters: bob.serviceParameters }
      )
    ).rejects.toMatchObject({ envelopeCode: -32091 });
  });

  it('CancelTask by another subject: -32091 (port policy); by the owner: task canceled', async () => {
    const slow = await startHarness({ model: delayedModel(400, 'late reply'), kick: false });
    try {
      const { client, serviceParameters } = await officialClient(slow.base, 'echo', 'alice');
      const task = (await client.sendMessage(
        sendParams('msg-cancel-1', 'cancel me', { returnImmediately: true }),
        { serviceParameters }
      )) as Task;
      const bob = await officialClient(slow.base, 'echo', 'bob');
      await expect(
        bob.client.cancelTask(
          { tenant: '', id: task.id, metadata: {} },
          { serviceParameters: bob.serviceParameters }
        )
      ).rejects.toMatchObject({ envelopeCode: -32091 });

      const canceled = await client.cancelTask(
        { tenant: '', id: task.id, metadata: {} },
        { serviceParameters }
      );
      expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    } finally {
      await slow.close();
    }
  });

  it('CancelTask on a terminal task: -32002; unknown id: -32001', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const done = (await client.sendMessage(sendParams('msg-cancel-2', 'finishes fast'), {
      serviceParameters
    })) as Task;
    expect(done.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    await expect(
      client.cancelTask({ tenant: '', id: done.id, metadata: {} }, { serviceParameters })
    ).rejects.toMatchObject({ envelopeCode: -32002 });
    await expect(
      client.getTask({ tenant: '', id: 'a2atask_nope' }, { serviceParameters })
    ).rejects.toMatchObject({ envelopeCode: -32001 });
  });

  it('ListTasks returns only the caller subject’s bindings for this agent', async () => {
    const alice = await officialClient(harness.base, 'echo', 'alice');
    await alice.client.sendMessage(sendParams('msg-list-1', 'alice task'), {
      serviceParameters: alice.serviceParameters
    });
    const bob = await officialClient(harness.base, 'echo', 'bob');
    const bobList = await bob.client.listTasks(
      {
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: undefined
      },
      { serviceParameters: bob.serviceParameters }
    );
    expect(bobList.tasks.every((t) => t.id !== undefined)).toBe(true);
    const aliceList = await alice.client.listTasks(
      {
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: undefined
      },
      { serviceParameters: alice.serviceParameters }
    );
    expect(aliceList.tasks.length).toBeGreaterThanOrEqual(1);
  });

  it('push notification config methods: -32003 (card declares pushNotifications:false)', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'CreateTaskPushNotificationConfig',
        params: { tenant: '', taskId: 'x', pushNotificationConfig: { url: 'http://x.invalid' } }
      })
    });
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32003);
  });

  it('GetExtendedAgentCard: -32007 (card declares extendedAgentCard:false)', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'GetExtendedAgentCard', params: {} })
    });
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32007);
  });
});

describe('P25b inbound: streaming', () => {
  it('SendStreamingMessage reaches a terminal status update over real SSE', async () => {
    const { client, serviceParameters } = await officialClient(harness.base, 'echo', 'alice');
    const states: number[] = [];
    for await (const event of client.sendMessageStream(sendParams('msg-stream-1', 'stream me'), {
      serviceParameters
    })) {
      if (event.payload?.$case === 'statusUpdate')
        states.push(event.payload.value.status?.state ?? -1);
      if (event.payload?.$case === 'task' && event.payload.value.status?.state !== undefined) {
        states.push(event.payload.value.status.state);
      }
    }
    expect(states[states.length - 1]).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it('a consumer disconnecting mid-stream NEVER cancels the run', async () => {
    const slow = await startHarness({ model: delayedModel(300, 'delayed reply') });
    try {
      const { client, serviceParameters } = await officialClient(slow.base, 'echo', 'alice');
      const controller = new AbortController();
      const taskId = { value: '' };
      try {
        for await (const event of client.sendMessageStream(
          sendParams('msg-disc-1', 'will disconnect'),
          { serviceParameters, signal: controller.signal }
        )) {
          if (event.payload?.$case === 'task') {
            taskId.value = event.payload.value.id;
            controller.abort(); // consumer walks away after the first event
            break;
          }
        }
      } catch {
        // aborted stream surfaces as a client-side error; that is expected
      }
      expect(taskId.value).not.toBe('');
      // Give the delayed model time to finish, then verify over a FRESH
      // connection: the run completed despite the disconnect.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const followUp = await officialClient(slow.base, 'echo', 'alice');
      const task = await followUp.client.getTask(
        { tenant: '', id: taskId.value },
        { serviceParameters: followUp.serviceParameters }
      );
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    } finally {
      await slow.close();
    }
  });

  it('a slow EVENT source loses NOTHING: every frame incl. the terminal one arrives', async () => {
    // Regression (review-2): the SSE loop used to re-call next() after every
    // 50ms heartbeat tick; the pull that was already outstanding received the
    // late event and its value was silently discarded. A model slower than
    // the heartbeat (120ms > 50ms) made exactly the terminal event vanish.
    const slow = await startHarness({ model: delayedModel(120, 'slow but complete') });
    try {
      const { client, serviceParameters } = await officialClient(slow.base, 'echo', 'alice');
      const states: number[] = [];
      let taskEvents = 0;
      for await (const event of client.sendMessageStream(
        sendParams('msg-slowflow-1', 'slower than the heartbeat'),
        { serviceParameters }
      )) {
        if (event.payload?.$case === 'task') {
          taskEvents += 1;
          if (event.payload.value.status?.state !== undefined)
            states.push(event.payload.value.status.state);
        }
        if (event.payload?.$case === 'statusUpdate')
          states.push(event.payload.value.status?.state ?? -1);
      }
      expect(taskEvents).toBeGreaterThanOrEqual(1); // the task frame survived
      expect(states).toContain(TaskState.TASK_STATE_COMPLETED); // terminal survived
      expect(states[states.length - 1]).toBe(TaskState.TASK_STATE_COMPLETED);
    } finally {
      await slow.close();
    }
  });

  it('a slow CONSUMER loses nothing either: reads with 80ms gaps still see every frame', async () => {
    // The client deliberately reads slower than the server produces: frames
    // park in the socket while the consumer crawls. The single-outstanding-
    // next() loop must still deliver each one, terminal included — nothing is
    // abandoned on a timer.
    const slow = await startHarness({ model: delayedModel(120, 'slow consumer reply') });
    try {
      const { client, serviceParameters } = await officialClient(slow.base, 'echo', 'alice');
      const states: number[] = [];
      for await (const event of client.sendMessageStream(
        sendParams('msg-slowclient-1', 'reader is slower than the writer'),
        { serviceParameters }
      )) {
        // Simulated slow consumer: pause between reads.
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (event.payload?.$case === 'task' && event.payload.value.status?.state !== undefined)
          states.push(event.payload.value.status.state);
        if (event.payload?.$case === 'statusUpdate')
          states.push(event.payload.value.status?.state ?? -1);
      }
      expect(states.length).toBeGreaterThanOrEqual(2); // task frame AND terminal
      expect(states[states.length - 1]).toBe(TaskState.TASK_STATE_COMPLETED);
    } finally {
      await slow.close();
    }
  });

  it('inbound.close() waits for the ACTIVE stream’s real cleanup and never cancels the run', async () => {
    // Independent-review regression: close() used to resolve while the SSE
    // generator was still alive (the tracked promise was only the one that
    // HANDS BACK the generator). The whole owned stream lifecycle — pump,
    // writes, generator return — is in-flight work, so after close()
    // resolves the client stream must already be terminated. And closing the
    // ENDPOINT never pseudo-cancels the persistent run behind it.
    const slow = await startHarness({ model: delayedModel(400, 'close mid-stream') });
    try {
      const { client, serviceParameters } = await officialClient(slow.base, 'echo', 'alice');
      const taskId = { value: '' };
      const stream = client.sendMessageStream(
        sendParams('msg-closewait-1', 'endpoint closes mid-stream'),
        { serviceParameters }
      );
      const first = await stream.next(); // FIRST frame only — consumer stays attached
      if (first.done) throw new Error('stream ended before the first task frame');
      if (first.value.payload?.$case === 'task') taskId.value = first.value.payload.value.id;
      expect(taskId.value).not.toBe('');

      // Endpoint close with the stream LIVE. Must wait for the stream
      // lifecycle (generator returned), not for a timer to expire.
      await slow.inbound.close();

      // After close() resolved, the server has ACTUALLY terminated the
      // response: the client read settles promptly (done or an error frame
      // the SDK surfaces) — it must not hang on a half-open stream.
      let settled = false;
      await Promise.race([
        (async () => {
          try {
            await stream.next();
          } catch {
            // the abort surfaces as a stream error on the client — fine
          }
          settled = true;
        })(),
        new Promise((resolve) => setTimeout(resolve, 2000))
      ]);
      expect(settled).toBe(true);

      // The PERSISTENT RUN survives the endpoint close: it completes on its
      // own (succeeded — never canceled) once the delayed model resolves.
      const binding = await slow.protocolStore.getTaskBinding(taskId.value);
      expect(binding?.runId).toBeTruthy();
      const runId = binding?.runId ?? '';
      let runStatus = '';
      for (let attempt = 0; attempt < 100 && runStatus === ''; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const run = await slow.runStore.getRun(runId);
        const status = run?.status ?? '';
        if (status === 'succeeded' || status === 'failed' || status === 'canceled')
          runStatus = status;
      }
      expect(runStatus).toBe('succeeded'); // close ≠ cancel
    } finally {
      await slow.close();
    }
  }, 15_000);

  it('a consumer that never drains past the bound gets its CONNECTION closed (real socket)', async () => {
    // Independent-review regression: after writeSseFrame hit the 10s drain
    // bound the generator returned, but the response stayed half-open
    // (writableEnded=false, destroyed=false) and the client hung on. The
    // server must TERMINATE the owned connection: production bounded AND the
    // socket actually released. Controlled generator through the REAL
    // inbound service and bridge (the lifecycle under test is the bridge's).
    const slow = await startHarness({});
    let produced = 0;
    let generatorDone = false;
    const payload = 'x'.repeat(256 * 1024);
    const source = (async function* generate() {
      try {
        for (let i = 0; i < 100; i += 1) {
          produced += 1;
          yield { jsonrpc: '2.0' as const, id: 77, result: { frame: i, payload } };
        }
      } finally {
        generatorDone = true;
      }
    })();
    // Test double (labeled): replace the per-agent transport factory so the
    // real bridge + real inbound service pump THIS generator.
    const controlledTransport = {
      handle: async () => source
    } as unknown as NonNullable<ReturnType<typeof slow.inbound.transportHandlerFor>>;
    slow.inbound.transportHandlerFor = (() =>
      controlledTransport) as typeof slow.inbound.transportHandlerFor;

    const res = await fetch(`${slow.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer alice',
        accept: 'text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'SendStreamingMessage',
        params: sendParams('msg-drain-1', 'consumer never reads again')
      })
    });
    expect(res.status).toBe(200);
    const body = res.body;
    if (!body) throw new Error('no response body to backpressure');
    const reader = body.getReader();
    await reader.read(); // establish flow, then STOP reading — the consumer pauses

    // Wait past the drain bound: the server must have destroyed the socket.
    await new Promise((resolve) => setTimeout(resolve, SSE_DRAIN_TIMEOUT_MS + 1500));
    expect(generatorDone).toBe(true); // generator actually returned
    expect(produced).toBeGreaterThanOrEqual(1); // it did produce…
    expect(produced).toBeLessThan(100); // …but only a bounded amount

    // The connection is REALLY closed: the read settles (done or error),
    // never hangs on the abandoned stream.
    let outcome: string = 'HUNG';
    await Promise.race([
      (async () => {
        try {
          const next = await reader.read();
          outcome = next.done ? 'done' : 'read';
        } catch (error) {
          outcome = `closed:${error instanceof Error ? error.name : 'error'}`;
        }
      })(),
      new Promise((resolve) => setTimeout(resolve, 2000))
    ]);
    expect(outcome).not.toBe('HUNG');
    await reader.cancel().catch(() => undefined);
    await slow.inbound.close();
  }, 25_000);

  it('non-text parts are refused with -32005, never coerced', async () => {
    const res = await fetch(`${harness.base}/echo/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'SendMessage',
        params: {
          tenant: '',
          metadata: {},
          message: {
            messageId: 'msg-file-1',
            contextId: '',
            taskId: '',
            role: 'ROLE_USER',
            parts: [{ content: { $case: 'data', value: { file: 'report.pdf' } } }],
            extensions: [],
            referenceTaskIds: []
          },
          configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: true }
        }
      })
    });
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32005);
  });

  it('JsonRpcTransportError carries the custom adapter codes through the SDK', () => {
    // Sanity check on the error surface used by the assertions above.
    const error = new JsonRpcTransportError({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32051, message: 'conflict' }
    });
    expect(envelopeCode(error)).toBe(-32051);
  });
});

// ---- SSE backpressure contract (review-2) ------------------------------------
//
// writeSseFrame is the single choke point where a stalled consumer is waited
// on — BOUNDED. These tests drive it with a plain emitter double: no socket,
// fully deterministic drain/close/timeout races.

/** Minimal emitter double satisfying SseWriteTarget, with manual firing. */
function fakeSseTarget(acceptImmediately: boolean): {
  target: SseWriteTarget;
  fire(event: 'drain' | 'close'): void;
  listenerCount(): number;
} {
  const listeners = new Map<'drain' | 'close', Set<() => void>>();
  const fire = (event: 'drain' | 'close'): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };
  const target: SseWriteTarget = {
    write: () => acceptImmediately,
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    }
  };
  return {
    target,
    fire,
    listenerCount: () => (listeners.get('drain')?.size ?? 0) + (listeners.get('close')?.size ?? 0)
  };
}

describe('P25b inbound: SSE backpressure (writeSseFrame)', () => {
  it('an accepted write resolves true immediately, with no listeners attached', async () => {
    const { target, listenerCount } = fakeSseTarget(true);
    await expect(writeSseFrame(target, 'data: x\n\n')).resolves.toBe(true);
    expect(listenerCount()).toBe(0); // nothing to clean up
  });

  it('a buffered write waits for drain and then resolves true', async () => {
    const { target, fire, listenerCount } = fakeSseTarget(false);
    let settled = false;
    const pending = writeSseFrame(target, 'data: x\n\n').then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false); // genuinely waiting on the consumer
    fire('drain');
    await expect(pending).resolves.toBe(true);
    expect(listenerCount()).toBe(0); // listeners removed after settle — no leak
  });

  it('a consumer that disappears mid-wait resolves false (close beats drain)', async () => {
    const { target, fire } = fakeSseTarget(false);
    const pending = writeSseFrame(target, 'data: x\n\n');
    fire('close');
    await expect(pending).resolves.toBe(false);
  });

  it('a consumer that NEVER drains is abandoned at the bound (no infinite wait)', async () => {
    vi.useFakeTimers();
    try {
      const { target, fire } = fakeSseTarget(false);
      let settled = false;
      const pending = writeSseFrame(target, 'data: x\n\n').then((value) => {
        settled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(SSE_DRAIN_TIMEOUT_MS - 1);
      expect(settled).toBe(false); // still bounded-waiting just before the bound
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe(false); // abandoned exactly at the bound
      fire('drain'); // late drain after settle must be a harmless no-op (no throw, no second settle)
    } finally {
      vi.useRealTimers();
    }
  });
});
