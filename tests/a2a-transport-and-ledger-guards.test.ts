import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  A2AInboundService,
  A2AOutboundRefusedError,
  A2AOutboundService,
  InMemoryA2AProtocolStore,
  SqlA2AProtocolStore,
  createA2AHttpHandler,
  sessionExecutionPrincipalOf,
  type A2AApprovedPeer,
  type A2AAuthorizationPort,
  type A2APeerCredentialResolver,
  type A2APeerRegistry,
  type A2AProtocolStore,
  type A2APublishedAgent,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';

const ALICE: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};

function makeAgent(agentKey: string): A2APublishedAgent {
  return {
    agentKey,
    name: `Agent ${agentKey}`,
    description: `Test agent ${agentKey}`,
    version: '1.0.0',
    publicCard: false,
    skills: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    tools: [],
    agent: null
  };
}

const ALPHA_AGENT = makeAgent('alpha');
const BETA_AGENT = makeAgent('beta');

const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function makeInbound(options?: {
  protocolStore?: A2AProtocolStore;
  runs?: ReadonlyMap<string, RunRecord>;
  agents?: readonly A2APublishedAgent[];
}): {
  inbound: A2AInboundService;
  authorization: A2AAuthorizationPort;
  protocolStore: A2AProtocolStore;
} {
  const published = options?.agents ?? [ALPHA_AGENT, BETA_AGENT];
  const protocolStore = options?.protocolStore ?? new InMemoryA2AProtocolStore();
  const runs = options?.runs ?? new Map<string, RunRecord>();
  const authorization: A2AAuthorizationPort = {
    authenticate: async () => ALICE,
    authorize: async () => ({ allowed: true }),
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
  const inbound = new A2AInboundService({
    agents: {
      listPublishedAgents: async () => [...published],
      findPublishedAgent: async (key) => published.find((a) => a.agentKey === key) ?? null
    },
    authorization,
    protocolStore,
    runService: {
      submit: async () => {
        throw new Error('unexpected submit');
      },
      cancel: async () => ({ outcome: 'rejected', reason: 'run-missing' })
    } as unknown as ConstructorParameters<typeof A2AInboundService>[0]['runService'],
    runStore: {
      getRun: async (runId: string) => runs.get(runId) ?? null,
      listEvents: async () => ({
        events: [],
        cursor: 0,
        head: 0,
        gap: false,
        snapshotRequired: false
      })
    } as unknown as ConstructorParameters<typeof A2AInboundService>[0]['runStore'],
    config: {
      baseUrl: 'http://127.0.0.1',
      pollIntervalMs: 10,
      blockingWaitMs: 500
    }
  });
  return { inbound, authorization, protocolStore };
}

async function startBridge(inbound: A2AInboundService, authorization: A2AAuthorizationPort) {
  const server = createServer(createA2AHttpHandler({ inbound, authorization }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    port
  };
}

function makePeerCard(url: string) {
  return {
    name: 'Cancel Test Peer',
    description: 'Peer fixture for cancelTask error sanitization tests',
    version: '1.0.0',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: []
  };
}

const NOOP_CREDENTIALS: A2APeerCredentialResolver = {
  resolveHeaders: async () => ({})
};

describe('A2A inbound SSE heartbeat lifecycle and close safety', () => {
  it('clears heartbeat timers/abort listeners on fast SSE bursts and causes zero UnhandledRejection on close()', async () => {
    const { inbound, authorization } = makeInbound();
    await inbound.start();

    let maxAbortListenersDuringStream = 0;
    const controlledTransport = {
      handle: async () =>
        (async function* () {
          for (let i = 0; i < 16; i += 1) {
            maxAbortListenersDuringStream = Math.max(
              maxAbortListenersDuringStream,
              getEventListeners(inbound.abortSignal(), 'abort').length
            );
            yield { jsonrpc: '2.0' as const, id: 1, result: { seq: i } };
          }
        })()
    } as unknown as NonNullable<ReturnType<typeof inbound.transportHandlerFor>>;
    inbound.transportHandlerFor = (() => controlledTransport) as typeof inbound.transportHandlerFor;

    const { origin } = await startBridge(inbound, authorization);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const res = await fetch(`${origin}/a2a/alpha/jsonrpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer alice',
          accept: 'text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'SendStreamingMessage',
          params: {}
        })
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).toContain('"seq":15');
      expect(maxAbortListenersDuringStream).toBeLessThanOrEqual(1);
      expect(getEventListeners(inbound.abortSignal(), 'abort')).toHaveLength(0);

      // Immediately close within the 50ms heartbeat window of the burst:
      // orphaned heartbeat timers/listeners must not reject unobserved.
      await inbound.close();
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ends an active SSE stream cleanly on inbound.close() without emitting a spurious -32603 stream failed frame', async () => {
    const { inbound, authorization } = makeInbound();
    await inbound.start();

    let firstFrameYielded!: () => void;
    const yieldedGate = new Promise<void>((resolve) => {
      firstFrameYielded = resolve;
    });
    let generatorCleanedUp = false;

    const controlledTransport = {
      handle: async () =>
        (async function* () {
          try {
            yield { jsonrpc: '2.0' as const, id: 9, result: { step: 'initial' } };
            firstFrameYielded();
            await new Promise<void>((resolve) => {
              const signal = inbound.abortSignal();
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => setTimeout(resolve, 10), { once: true });
            });
          } finally {
            generatorCleanedUp = true;
          }
        })()
    } as unknown as NonNullable<ReturnType<typeof inbound.transportHandlerFor>>;
    inbound.transportHandlerFor = (() => controlledTransport) as typeof inbound.transportHandlerFor;

    const { origin } = await startBridge(inbound, authorization);
    const res = await fetch(`${origin}/a2a/alpha/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer alice',
        accept: 'text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'SendStreamingMessage',
        params: {}
      })
    });

    await yieldedGate;
    // Allow the first SSE chunk to flush and the next pull to enter the heartbeat wait.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await inbound.close();

    const bodyText = await res.text();
    expect(bodyText).toContain('"step":"initial"');
    expect(bodyText).not.toContain('stream failed');
    expect(generatorCleanedUp).toBe(true);
  });

  it('skips writing SSE headers and drains promptly when client disconnects before streamSse starts', async () => {
    const { inbound, authorization } = makeInbound();
    await inbound.start();

    let handleEntered!: () => void;
    const handleStarted = new Promise<void>((resolve) => {
      handleEntered = resolve;
    });
    let releaseHandle!: () => void;
    const handleGate = new Promise<void>((resolve) => {
      releaseHandle = resolve;
    });

    let nextCalled = false;
    let returnCalled = false;
    const controlledTransport = {
      handle: async () => {
        handleEntered();
        await handleGate;
        const iterator: AsyncGenerator<
          { jsonrpc: string; id: number; result: unknown },
          void,
          undefined
        > = {
          next: async () => {
            nextCalled = true;
            return { value: { jsonrpc: '2.0', id: 3, result: {} }, done: false };
          },
          return: async () => {
            returnCalled = true;
            return { value: undefined, done: true };
          },
          throw: async (err) => {
            throw err;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
          [Symbol.asyncDispose]: async () => {
            returnCalled = true;
          }
        };
        return iterator;
      }
    } as unknown as NonNullable<ReturnType<typeof inbound.transportHandlerFor>>;
    inbound.transportHandlerFor = (() => controlledTransport) as typeof inbound.transportHandlerFor;

    const { port } = await startBridge(inbound, authorization);
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'SendStreamingMessage',
      params: {}
    });

    await new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/a2a/alpha/jsonrpc',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            authorization: 'Bearer alice',
            accept: 'text/event-stream'
          }
        },
        () => {}
      );
      req.on('error', () => {});
      req.write(payload);
      req.end(() => {
        void handleStarted.then(() => {
          req.destroy();
          setTimeout(resolve, 25);
        });
      });
    });

    const closeStart = Date.now();
    releaseHandle();
    await inbound.close();
    expect(Date.now() - closeStart).toBeLessThan(1_000);
    expect(nextCalled).toBe(false);
    expect(returnCalled).toBe(true);
  });
});

describe('A2AOutboundService.cancelTask peer error sanitization', () => {
  async function startCancelPeer(mode: 'refused-32601' | 'internal-32603'): Promise<{
    server: Server;
    baseUrl: string;
  }> {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const rpc = JSON.parse(body || '{}') as { id?: number; method?: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (rpc.method === 'SendMessage') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: {
                task: {
                  id: 'remote-task-1',
                  contextId: 'ctx-cancel-1',
                  status: { state: 'TASK_STATE_WORKING' },
                  history: []
                }
              }
            })
          );
          return;
        }
        if (mode === 'refused-32601') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id ?? 2,
              error: {
                code: -32601,
                message: 'Cancel disabled; upstream Bearer secret-peer-token-123'
              }
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? 2,
            error: {
              code: -32603,
              message: "DB crash: SELECT * FROM secrets WHERE token='leak-456'"
            }
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    return { server, baseUrl: `http://127.0.0.1:${port}` };
  }

  function makeOutbound(baseUrl: string, fetchImpl: typeof fetch = fetch): A2AOutboundService {
    const peer: A2AApprovedPeer = {
      peerId: 'peer-1',
      baseUrl,
      cardJson: makePeerCard(`${baseUrl}/rpc`),
      credentialRef: null
    };
    const peers: A2APeerRegistry = {
      getPeer: async (peerId) => (peerId === 'peer-1' ? peer : null)
    };
    const authorization: A2AAuthorizationPort = {
      authenticate: async () => ALICE,
      authorize: async () => ({ allowed: true }),
      executionPrincipalOf: sessionExecutionPrincipalOf
    };
    const service = new A2AOutboundService({
      peers,
      credentials: NOOP_CREDENTIALS,
      protocolStore: new InMemoryA2AProtocolStore(),
      authorization,
      config: {
        requestTimeoutMs: 2_000,
        verifyListPageSize: 50,
        fetchImpl
      }
    });
    cleanup.push(() => service.close());
    return service;
  }

  it('wraps provable peer refusals in A2AOutboundRefusedError without leaking raw peer text', async () => {
    const peer = await startCancelPeer('refused-32601');
    const outbound = makeOutbound(peer.baseUrl);
    const sent = await outbound.send({
      peerId: 'peer-1',
      principal: ALICE,
      messageId: 'msg-cancel-refused',
      text: 'start working'
    });
    expect(sent.outcome).toBe('task');

    let caught: unknown;
    try {
      await outbound.cancelTask(ALICE, 'peer-1', 'remote-task-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(A2AOutboundRefusedError);
    expect((caught as A2AOutboundRefusedError).code).toBe('-32601');
    expect((caught as Error).message).toBe('method not supported by the peer');
    expect((caught as Error).message).not.toContain('secret-peer-token-123');
  });

  it('sanitizes unknown cancel failures so raw peer error messages never enter detail', async () => {
    const peer = await startCancelPeer('internal-32603');
    const outbound = makeOutbound(peer.baseUrl);
    const sent = await outbound.send({
      peerId: 'peer-1',
      principal: ALICE,
      messageId: 'msg-cancel-unknown',
      text: 'start working'
    });
    expect(sent.outcome).toBe('task');

    const result = await outbound.cancelTask(ALICE, 'peer-1', 'remote-task-1');
    expect(result.outcome).toBe('unknown');
    expect(result.snapshot).toBeNull();
    expect(result.detail).toBe('remote error envelope -32603');
    expect(result.detail).not.toContain('leak-456');
  });
});

describe('RunBackedA2ARequestHandler.listTasks per-agent LIMIT isolation', () => {
  function makeRunRecord(id: string, now: Date): RunRecord {
    return {
      id,
      tenantId: ALICE.tenantId,
      workspaceId: ALICE.workspaceId,
      status: 'running',
      output: null,
      failure: null,
      createdAt: now,
      updatedAt: now
    } as unknown as RunRecord;
  }

  async function seedCrossAgentBindings(store: A2AProtocolStore): Promise<Map<string, RunRecord>> {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const runs = new Map<string, RunRecord>();
    for (let i = 0; i < 3; i += 1) {
      const now = new Date(t0.getTime() + i * 1_000);
      const runId = `run-alpha-${i}`;
      runs.set(runId, makeRunRecord(runId, now));
      await store.bindTask({
        externalTaskId: `task-alpha-${i}`,
        externalContextId: 'ctx-shared',
        runId,
        tenantId: ALICE.tenantId,
        workspaceId: ALICE.workspaceId,
        ownerSubjectId: ALICE.id,
        ownerSubjectKind: 'user',
        agentKey: 'alpha',
        originMessageId: `msg-alpha-${i}`,
        originMessageText: `alpha ${i}`,
        now
      });
    }
    const betaTime = new Date(t0.getTime() + 10_000);
    runs.set('run-beta-0', makeRunRecord('run-beta-0', betaTime));
    await store.bindTask({
      externalTaskId: 'task-beta-0',
      externalContextId: 'ctx-shared',
      runId: 'run-beta-0',
      tenantId: ALICE.tenantId,
      workspaceId: ALICE.workspaceId,
      ownerSubjectId: ALICE.id,
      ownerSubjectKind: 'user',
      agentKey: 'beta',
      originMessageId: 'msg-beta-0',
      originMessageText: 'beta 0',
      now: betaTime
    });
    return runs;
  }

  it('returns beta tasks via InMemoryA2AProtocolStore even when older alpha bindings exceed pageSize', async () => {
    const store = new InMemoryA2AProtocolStore();
    const runs = await seedCrossAgentBindings(store);
    const { inbound, authorization } = makeInbound({ protocolStore: store, runs });
    await inbound.start();
    cleanup.push(() => inbound.close());
    const { origin } = await startBridge(inbound, authorization);

    const res = await fetch(`${origin}/a2a/beta/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer alice'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'ListTasks',
        params: { pageSize: 2 }
      })
    });
    const body = (await res.json()) as {
      result?: { tasks?: Array<{ id: string }>; totalSize?: number };
    };
    expect(res.status).toBe(200);
    expect(body.result?.tasks?.map((t) => t.id)).toEqual(['task-beta-0']);
    expect(body.result?.totalSize).toBe(1);
  });

  it('returns beta tasks via SqlA2AProtocolStore on SQLite even when older alpha bindings exceed pageSize', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-a2a-list-tasks-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
    cleanup.push(() => db.close());
    await db.query(
      `CREATE TABLE a2a_task_bindings (
         external_task_id TEXT PRIMARY KEY,
         external_context_id TEXT NOT NULL,
         run_id TEXT NOT NULL UNIQUE,
         tenant_id TEXT NOT NULL,
         workspace_id TEXT NOT NULL,
         owner_subject_id TEXT NOT NULL,
         owner_subject_kind TEXT NOT NULL,
         agent_key TEXT NOT NULL,
         origin_message_id TEXT NOT NULL,
         origin_message_text TEXT,
         created_at TEXT NOT NULL
       )`
    );
    const store = new SqlA2AProtocolStore(sqliteEngine(db));
    const runs = await seedCrossAgentBindings(store);
    const { inbound, authorization } = makeInbound({ protocolStore: store, runs });
    await inbound.start();
    cleanup.push(() => inbound.close());
    const { origin } = await startBridge(inbound, authorization);

    const res = await fetch(`${origin}/a2a/beta/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer alice'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'ListTasks',
        params: { pageSize: 2 }
      })
    });
    const body = (await res.json()) as {
      result?: { tasks?: Array<{ id: string }>; totalSize?: number };
    };
    expect(res.status).toBe(200);
    expect(body.result?.tasks?.map((t) => t.id)).toEqual(['task-beta-0']);
    expect(body.result?.totalSize).toBe(1);
  });
});
