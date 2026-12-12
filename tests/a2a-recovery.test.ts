import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentCard, Role, TaskState } from '@a2a-js/sdk';
import type { Task } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  ServerCallContext,
  type AgentExecutor
} from '@a2a-js/sdk/server';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  A2AInboundService,
  A2AOutboundService,
  A2A_PRINCIPAL_STATE_KEY,
  InMemoryA2APeerApprovalStore,
  InMemoryA2AProtocolStore,
  LiveApprovedPeerDirectory,
  SqlA2AProtocolStore,
  sessionExecutionPrincipalOf,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2APublishedAgent,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';

/**
 * P25b recovery + concurrency contract:
 *  - inbound crash windows and process rebuild over the real ledger,
 *  - the ATOMIC send claim (concurrent/cross-instance sends → exactly ONE
 *    wire request, ledger sendAttempts 1),
 *  - LOCAL principal isolation of outbound intents (the peer is a
 *    destination, never a local caller; two principals never share, replay,
 *    or take over each other's intents),
 *  - remote reads/cancels anchored to the caller's own intents (refusal
 *    costs ZERO remote requests),
 *  - outbound no-resend discipline against an EXCLUSIVE official SDK peer.
 * No shared databases, no providers — deterministic test doubles only.
 */

const ALICE_LOCAL: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-local',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  authenticatedBy: 'http-session'
};
const BOB_OTHER_TENANT: A2ATransportPrincipal = {
  kind: 'user',
  id: 'user-bob',
  tenantId: 'tenant-b',
  workspaceId: 'ws-9',
  authenticatedBy: 'http-session'
};

function makeAuthorization(denials: readonly string[] = []): A2AAuthorizationPort {
  return {
    async authenticate() {
      return ALICE_LOCAL;
    },
    async authorize(principal, operation) {
      // Denial entries are `"<operation-kind>:<principal-id>"`.
      if (denials.includes(`${operation.kind}:${principal.id}`)) {
        return { allowed: false, code: 'policy-denied', message: `denied ${operation.kind}` };
      }
      return { allowed: true };
    },
    executionPrincipalOf: sessionExecutionPrincipalOf
  };
}

const allowAllAuthorization: A2AAuthorizationPort = makeAuthorization();

const ECHO_AGENT: A2APublishedAgent = {
  agentKey: 'echo',
  name: 'Echo Agent',
  description: 'Recovery verification agent',
  version: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echo', tags: ['test'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  tools: ['test.echo'],
  agent: null
};

const agentsSource: A2ACardSource = {
  async listPublishedAgents() {
    return [ECHO_AGENT];
  }
};

/**
 * WIRE shape of a text part: the A2A 1.0 proto oneof serializes a text part
 * as {"text": "..."} (verified against @a2a-js/sdk@1.2.0 Part.toJSON). Raw
 * JSON-RPC bodies below the official client must use THIS shape — the
 * internal {content:{$case}} form is what the SDK hands the handler AFTER
 * fromJSON, not what goes on the wire.
 */
function wireTextPart(value: string) {
  return { text: value };
}

/** INTERNAL SDK shape for Messages handed to the event bus (pre-toJSON). */
function internalTextPart(value: string) {
  return {
    content: { $case: 'text' as const, value },
    metadata: undefined,
    filename: '',
    mediaType: ''
  };
}

const openServers: Server[] = [];

function listen(
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse
  ) => void
): Promise<string> {
  const server = createServer(handler);
  openServers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

afterEach(async () => {
  await Promise.all(
    openServers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
});

// ---- official SDK peer (exclusive to these tests) ---------------------------

interface SdkPeer {
  readonly url: string;
  readonly sendMessageCount: { value: number };
}

/**
 * Real local A2A 1.0 peer built ONLY from official SDK pieces: the projected
 * card, DefaultRequestHandler with InMemoryTaskStore and a deterministic
 * executor, served through the SDK's own JsonRpcTransportHandler on
 * node:http. `mode`:
 *   'instant'   — every task completes immediately (default);
 *   'two-phase' — the FIRST message of a task leaves it WORKING (a
 *                 legitimate continuation target) and the SECOND completes
 *                 it, so continuation semantics are exercisable end to end.
 */
async function startSdkPeer(options: { mode?: 'instant' | 'two-phase' } = {}): Promise<SdkPeer> {
  const mode = options.mode ?? 'instant';
  const url = await listen(() => undefined); // reserve the port first
  const card = {
    name: 'Peer Agent',
    description: 'Official SDK peer for outbound verification',
    version: '1.0.0',
    provider: undefined,
    supportedInterfaces: [
      { url: `${url}/jsonrpc`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }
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
  };
  const sendMessageCount = { value: 0 };
  const taskMessageCounts = new Map<string, number>();
  const executor: AgentExecutor = {
    async execute(requestContext, bus) {
      sendMessageCount.value += 1;
      const taskId = requestContext.taskId;
      const contextId = requestContext.contextId;
      const userMessage = requestContext.userMessage;
      const timestamp = new Date().toISOString();
      const seen = (taskMessageCounts.get(taskId) ?? 0) + 1;
      taskMessageCounts.set(taskId, seen);
      bus.publish({
        kind: 'task',
        data: {
          id: taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp },
          artifacts: [],
          metadata: {},
          history: [userMessage]
        }
      });
      if (mode === 'two-phase' && seen === 1) {
        // Leave the task open: a legal continuation target.
        bus.finished();
        return;
      }
      const reply = {
        messageId: `peermsg_${taskId}`,
        contextId,
        taskId,
        role: Role.ROLE_AGENT,
        parts: [internalTextPart('peer completed the task')],
        metadata: {},
        extensions: [],
        referenceTaskIds: []
      };
      bus.publish({
        kind: 'statusUpdate',
        data: {
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_COMPLETED, message: reply, timestamp },
          metadata: undefined
        }
      });
      bus.finished();
    },
    // SDK 1.2.0 executor contract: cancelTask(taskId, bus). The deterministic
    // executor completes instantly; cancelling it is a no-op.
    cancelTask: async () => {}
  };
  const handler = new DefaultRequestHandler(
    AgentCard.fromJSON(card),
    new InMemoryTaskStore(),
    executor
  );
  const transport = new JsonRpcTransportHandler(handler);
  const server = openServers.pop();
  if (!server) throw new Error('peer port reservation lost');
  openServers.push(server);
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const reply = await transport.handle(
        Buffer.concat(chunks).toString('utf8'),
        new ServerCallContext({ state: new Map() })
      );
      if (reply && typeof (reply as { next?: unknown })['next'] === 'function') {
        res.writeHead(500).end('streaming not expected on this peer');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    })().catch((error) => {
      res.writeHead(500).end(String(error));
    });
  });
  return { url, sendMessageCount };
}

// ---- inbound recovery harness ------------------------------------------------

/**
 * Protocol store double that simulates the crash window BETWEEN submit and
 * bindTask: the first bindTask call throws (the process "dies" right after
 * the run ledger accepted the run, before the protocol binding landed).
 */
class CrashBetweenSubmitAndBindStore extends InMemoryA2AProtocolStore {
  failNextBind = false;

  override async bindTask(
    input: Parameters<InMemoryA2AProtocolStore['bindTask']>[0]
  ): Promise<Awaited<ReturnType<InMemoryA2AProtocolStore['bindTask']>>> {
    if (this.failNextBind) {
      this.failNextBind = false;
      throw new Error('simulated crash between submit and bind');
    }
    return super.bindTask(input);
  }
}

interface InboundStack {
  start(): Promise<A2AInboundService>;
  readonly runService: AgentRunService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryA2AProtocolStore;
}

function makeInboundStack(
  options: { protocolStore?: InMemoryA2AProtocolStore } = {}
): InboundStack {
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'recovered-run-output', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'a2a-recovery-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  const protocolStore = options.protocolStore ?? new InMemoryA2AProtocolStore();
  return {
    runService,
    runStore,
    protocolStore,
    async start() {
      const inbound = new A2AInboundService({
        agents: agentsSource,
        authorization: allowAllAuthorization,
        runService,
        runStore,
        protocolStore,
        config: {
          baseUrl: 'http://127.0.0.1:1/a2a',
          blockingWaitMs: 5_000,
          pollIntervalMs: 10
        }
      });
      await inbound.start();
      return inbound;
    }
  };
}

/**
 * Direct transport-level call into a live inbound service (raw JSON-RPC).
 * Result shapes differ per method on the wire (SendMessage wraps in {task},
 * GetTask/CancelTask return the Task directly), and enum fields arrive as
 * proto NAMES — both are normalized here so assertions use TaskState enums.
 */
async function rpc(
  inbound: A2AInboundService,
  method: string,
  params: unknown
): Promise<{ code: number; task?: Task }> {
  const transport = inbound.transportHandlerFor('echo');
  if (!transport) throw new Error('echo agent not published');
  // The HTTP bridge parks the authenticated principal in the context state;
  // the direct path must do the same or the handler fail-closes with -32090.
  const context = new ServerCallContext({
    state: new Map<string, unknown>([[A2A_PRINCIPAL_STATE_KEY, ALICE_LOCAL]])
  });
  const reply = await transport.handle(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    context
  );
  const envelope = (await (typeof (reply as { next?: unknown })['next'] === 'function'
    ? (reply as AsyncGenerator<{ result?: unknown; error?: { code: number } }>).next()
    : Promise.resolve(reply as { result?: unknown; error?: { code: number } }))) as {
    result?: { task?: unknown } & Record<string, unknown>;
    error?: { code: number };
  };
  if (envelope.error) return { code: envelope.error.code };
  const raw = envelope.result?.['task'] ?? envelope.result;
  if (raw === null || raw === undefined) return { code: 0 };
  const wireTask = raw as {
    id?: unknown;
    status?: { state?: unknown } & Record<string, unknown>;
  } & Record<string, unknown>;
  const stateName = typeof wireTask.status?.state === 'string' ? wireTask.status.state : undefined;
  const state =
    stateName !== undefined ? TaskState[stateName as keyof typeof TaskState] : undefined;
  const task = {
    ...wireTask,
    status: wireTask.status === undefined ? undefined : { ...wireTask.status, state }
  } as Task;
  return { code: 0, task };
}

function sendParams(messageId: string, text: string, returnImmediately = true) {
  return {
    tenant: '',
    metadata: {},
    message: {
      messageId,
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [wireTextPart(text)],
      metadata: {},
      extensions: [],
      referenceTaskIds: []
    },
    configuration: { acceptedOutputModes: ['text/plain'], returnImmediately }
  };
}

describe('P25b inbound recovery: crash windows', () => {
  it('a crash between submit and bind reconciles on rebuild: ONE run, ONE binding, stable task id', async () => {
    const protocolStore = new CrashBetweenSubmitAndBindStore();
    const stack = makeInboundStack({ protocolStore });
    const firstLife = await stack.start();
    // Window 1: intent durable + run submitted, binding never landed.
    protocolStore.failNextBind = true;
    const crashed = await rpc(firstLife, 'SendMessage', sendParams('msg-crash-1', 'crash window'));
    expect(crashed.code).not.toBe(0); // the process "died" mid-admission
    await firstLife.close();

    // Rebuild on the same stores: the replay must NOT create a second run.
    const secondLife = await stack.start();
    const replay = await rpc(secondLife, 'SendMessage', sendParams('msg-crash-1', 'crash window'));
    expect(replay.code).toBe(0);
    expect(replay.task?.id).toBeTruthy(); // the reconciled task came back
    await stack.runService.drain(10);

    const runs = await stack.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 100 }
    );
    expect(runs).toHaveLength(1); // stable submit key reconciled, not duplicated
    const intents = await stack.protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-local',
      limit: 10
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('submitted');
    expect(intents[0]?.runId).toBe(runs[0]?.id);
    const binding = await stack.protocolStore.getTaskBinding(intents[0]?.externalTaskId ?? '');
    expect(binding?.runId).toBe(runs[0]?.id);
    expect(binding?.agentKey).toBe('echo');

    // A third replay returns the SAME canonical task id.
    const third = await rpc(secondLife, 'SendMessage', sendParams('msg-crash-1', 'crash window'));
    expect(third.code).toBe(0);
    expect(third.task?.id).toBe(replay.task?.id);
    await secondLife.close();
  });

  it('a crash after binding replays the SAME task id without resubmitting', async () => {
    const stack = makeInboundStack();
    const inbound = await stack.start();
    const first = await rpc(inbound, 'SendMessage', sendParams('msg-crash-2', 'first arrival'));
    expect(first.code).toBe(0);
    await stack.runService.drain(10);
    const runsAfterFirst = await stack.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 100 }
    );
    const replay = await rpc(inbound, 'SendMessage', sendParams('msg-crash-2', 'first arrival'));
    expect(replay.code).toBe(0);
    expect(replay.task?.id).toBe(first.task?.id);
    const runsAfterReplay = await stack.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 100 }
    );
    expect(runsAfterReplay).toHaveLength(runsAfterFirst.length);
    await inbound.close();
  });

  it('concurrent duplicate sends racing across async submit arbitrate ONE canonical task id and ONE binding', async () => {
    const stack = makeInboundStack();
    // Hold both concurrent requests inside runService.submit until both have
    // passed recordInboundIntent with externalTaskId === null (the real async
    // storage / multi-replica overlap window).
    const originalSubmit = stack.runService.submit.bind(stack.runService);
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    stack.runService.submit = (async (...args: Parameters<AgentRunService['submit']>) => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
      return originalSubmit(...args);
    }) as AgentRunService['submit'];

    const inbound = await stack.start();
    const [first, second] = await Promise.all([
      rpc(inbound, 'SendMessage', sendParams('msg-concurrent-race', 'race payload')),
      rpc(inbound, 'SendMessage', sendParams('msg-concurrent-race', 'race payload'))
    ]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(first.task?.id).toBeTruthy();
    expect(second.task?.id).toBe(first.task?.id);

    const runs = await stack.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 100 }
    );
    expect(runs).toHaveLength(1);

    const bindings = await stack.protocolStore.listTaskBindings({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerSubjectId: 'user-local',
      ownerSubjectKind: 'user',
      limit: 100
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.externalTaskId).toBe(first.task?.id);
    expect(bindings[0]?.runId).toBe(runs[0]?.id);

    const intents = await stack.protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-local',
      limit: 10
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('submitted');
    expect(intents[0]?.externalTaskId).toBe(first.task?.id);
    await inbound.close();
  });

  it('a crash between bindTask and final intent submission reuses the bound task id and promotes intent state on replay', async () => {
    class CrashBeforeSubmittedStore extends InMemoryA2AProtocolStore {
      failNextSubmitted = true;

      override async updateInboundIntent(
        input: Parameters<InMemoryA2AProtocolStore['updateInboundIntent']>[0]
      ) {
        if (this.failNextSubmitted && input.state === 'submitted') {
          this.failNextSubmitted = false;
          throw new Error('simulated crash after bindTask before submitted update');
        }
        return super.updateInboundIntent(input);
      }
    }

    const protocolStore = new CrashBeforeSubmittedStore();
    const stack = makeInboundStack({ protocolStore });
    const firstLife = await stack.start();
    const crashed = await rpc(
      firstLife,
      'SendMessage',
      sendParams('msg-crash-after-bind', 'crash after bind')
    );
    expect(crashed.code).not.toBe(0);
    await firstLife.close();

    const bindingsAfterCrash = await protocolStore.listTaskBindings({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerSubjectId: 'user-local',
      ownerSubjectKind: 'user',
      limit: 100
    });
    expect(bindingsAfterCrash).toHaveLength(1);
    const canonicalTaskId = bindingsAfterCrash[0]!.externalTaskId;

    const secondLife = await stack.start();
    const replay = await rpc(
      secondLife,
      'SendMessage',
      sendParams('msg-crash-after-bind', 'crash after bind')
    );
    expect(replay.code).toBe(0);
    expect(replay.task?.id).toBe(canonicalTaskId);

    const bindingsAfterReplay = await protocolStore.listTaskBindings({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerSubjectId: 'user-local',
      ownerSubjectKind: 'user',
      limit: 100
    });
    expect(bindingsAfterReplay).toHaveLength(1);

    const intents = await protocolStore.listInboundIntents({
      peerKey: 'tenant-a/ws-1/user/user-local',
      limit: 10
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]?.state).toBe('submitted');
    expect(intents[0]?.externalTaskId).toBe(canonicalTaskId);
    await secondLife.close();
  });

  it('SqlA2AProtocolStore.updateInboundIntent preserves first-writer externalTaskId/runId and never downgrades submitted state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-a2a-sql-intent-'));
    const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
    try {
      await db.query(
        `CREATE TABLE a2a_inbound_intents (
           intent_id TEXT PRIMARY KEY,
           tenant_id TEXT NOT NULL,
           workspace_id TEXT NOT NULL,
           peer_key TEXT NOT NULL,
           message_id TEXT NOT NULL,
           request_digest TEXT NOT NULL,
           agent_key TEXT NOT NULL,
           context_id TEXT NOT NULL,
           local_submit_key TEXT NOT NULL,
           external_task_id TEXT,
           run_id TEXT,
           state TEXT NOT NULL,
           refusal_reason TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           CONSTRAINT a2a_inbound_intents_identity UNIQUE (peer_key, message_id, agent_key)
         )`
      );
      const store = new SqlA2AProtocolStore(sqliteEngine(db));
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const recorded = await store.recordInboundIntent({
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        peerKey: 'tenant-a/ws-1/user/user-local',
        messageId: 'msg-sql-fww',
        requestDigest: 'digest-1',
        agentKey: 'echo',
        contextId: 'ctx-1',
        localSubmitKey: 'submit-1',
        now: t0
      });
      expect(recorded.outcome).toBe('created');
      const intentId = recorded.record.intentId;

      const claimed = await store.updateInboundIntent({
        intentId,
        state: 'pending',
        externalTaskId: 'task-winner',
        runId: 'run-winner',
        now: new Date(t0.getTime() + 1000)
      });
      expect(claimed?.externalTaskId).toBe('task-winner');
      expect(claimed?.runId).toBe('run-winner');
      expect(claimed?.state).toBe('pending');

      const submitted = await store.updateInboundIntent({
        intentId,
        state: 'submitted',
        externalTaskId: 'task-loser',
        runId: 'run-loser',
        now: new Date(t0.getTime() + 2000)
      });
      expect(submitted?.externalTaskId).toBe('task-winner');
      expect(submitted?.runId).toBe('run-winner');
      expect(submitted?.state).toBe('submitted');

      const lateRacer = await store.updateInboundIntent({
        intentId,
        state: 'pending',
        externalTaskId: 'task-late',
        runId: 'run-late',
        now: new Date(t0.getTime() + 3000)
      });
      expect(lateRacer?.externalTaskId).toBe('task-winner');
      expect(lateRacer?.runId).toBe('run-winner');
      expect(lateRacer?.state).toBe('submitted');
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('P25b process rebuild', () => {
  it('a NEW inbound service over the same ledger serves old tasks and finishes them', async () => {
    const stack = makeInboundStack();
    const firstLife = await stack.start();
    const created = await rpc(firstLife, 'SendMessage', sendParams('msg-rebuild-1', 'rebuild me'));
    expect(created.code).toBe(0);
    await firstLife.close(); // process "dies" with the run still pending

    const secondLife = await stack.start(); // rebuild on the same stores
    const fetched = await rpc(secondLife, 'GetTask', { tenant: '', id: created.task?.id ?? '' });
    expect(fetched.code).toBe(0);
    expect(fetched.task?.id).toBe(created.task?.id);
    expect([TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING]).toContain(
      fetched.task?.status?.state
    ); // alive, not terminal, not lost
    await stack.runService.drain(10);
    const done = await rpc(secondLife, 'GetTask', { tenant: '', id: created.task?.id ?? '' });
    expect(done.task?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    // Cancel still routes through the real ledger on the rebuilt process.
    const secondTask = await rpc(
      secondLife,
      'SendMessage',
      sendParams('msg-rebuild-2', 'cancel after rebuild')
    );
    await stack.runService.recover();
    const canceled = await rpc(secondLife, 'CancelTask', {
      tenant: '',
      id: secondTask.task?.id ?? '',
      metadata: {}
    });
    expect([TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_WORKING]).toContain(
      canceled.task?.status?.state
    );
    await secondLife.close();
  });
});

describe('P25b old generations never advance new runs', () => {
  it('bindings stay independent: cancel one task, complete another', async () => {
    const stack = makeInboundStack();
    const inbound = await stack.start();
    const doomed = await rpc(inbound, 'SendMessage', sendParams('msg-gen-1', 'will cancel'));
    const keeper = await rpc(inbound, 'SendMessage', sendParams('msg-gen-2', 'will finish'));
    // runService.cancel takes a RUN id; the external task id maps through the
    // binding exactly as the adapter's own CancelTask does.
    const doomedBinding = await stack.protocolStore.getTaskBinding(doomed.task?.id ?? '');
    expect(doomedBinding).not.toBeNull();
    const cancelResult = await stack.runService.cancel(doomedBinding?.runId ?? '');
    expect(['canceled', 'canceling', 'rejected']).toContain(cancelResult.outcome);
    await stack.runService.drain(10);
    const doomedAfter = await rpc(inbound, 'GetTask', { tenant: '', id: doomed.task?.id ?? '' });
    const keeperAfter = await rpc(inbound, 'GetTask', { tenant: '', id: keeper.task?.id ?? '' });
    expect(doomedAfter.task?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(keeperAfter.task?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    const bindings = await stack.protocolStore.listTaskBindings({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerSubjectId: 'user-local',
      ownerSubjectKind: 'user',
      limit: 10
    });
    expect(bindings).toHaveLength(2);
    await inbound.close();
  });
});

// ---- outbound: atomic claim + principal isolation -----------------------------

interface OutboundStack {
  readonly service: A2AOutboundService;
  readonly protocolStore: InMemoryA2AProtocolStore;
  /** Wire requests that actually left through fetch (counted at the socket). */
  readonly wireRequests: { value: number };
}

/**
 * Never-settling fetch that still honors the SDK's abort signal — a send
 * whose response is lost must surface as an abort (timeout classification),
 * not hang the awaiting caller forever.
 */
function silentFetch(): typeof fetch {
  return (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // genuinely unobservable; caller owns the hang
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener(
        'abort',
        () => reject(signal.reason ?? new DOMException('aborted', 'AbortError')),
        { once: true }
      );
    });
}

async function startOutbound(options: {
  peer: SdkPeer;
  protocolStore?: InMemoryA2AProtocolStore;
  authorization?: A2AAuthorizationPort;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}): Promise<OutboundStack> {
  const protocolStore = options.protocolStore ?? new InMemoryA2AProtocolStore();
  const peers = [
    {
      peerId: 'peer-1',
      cardJson: {
        name: 'Peer Agent',
        description: 'Official SDK peer',
        version: '1.0.0',
        supportedInterfaces: [
          {
            url: `${options.peer.url}/jsonrpc`,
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
      baseUrl: options.peer.url,
      credentialRef: 'sealed-credential-ref-1'
    }
  ];
  const wireRequests = { value: 0 };
  const countingFetch: typeof fetch = (input, init) => {
    wireRequests.value += 1;
    const inner = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    return inner(input, init);
  };
  const service = new A2AOutboundService({
    peers: {
      async getPeer(peerId, _scope) {
        // This double stays scope-agnostic on purpose: the peer here is a
        // plain destination fixture, and principal isolation is proven by the
        // ledger assertions below (the production scope check lives in
        // LiveApprovedPeerDirectory, covered by tests/a2a-api.test.ts).
        return peers.find((p) => p.peerId === peerId) ?? null;
      }
    },
    credentials: {
      async resolveHeaders(request) {
        if (request.credentialRef !== 'sealed-credential-ref-1')
          throw new Error('unknown credential ref');
        // Sealed reference resolved to headers by the port; value never persisted.
        return { authorization: 'Bearer peer-token' };
      }
    },
    authorization: options.authorization ?? allowAllAuthorization,
    protocolStore,
    config: {
      requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
      verifyListPageSize: 50,
      fetchImpl: countingFetch
    }
  });
  return { service, protocolStore, wireRequests };
}

describe('P25b outbound: ATOMIC send claim (concurrency regression)', () => {
  it('8 concurrent sends of the same intent execute EXACTLY ONE wire send', async () => {
    const peer = await startSdkPeer();
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        service.send({
          peerId: 'peer-1',
          principal: ALICE_LOCAL,
          messageId: 'out-race-1',
          text: 'exactly once'
        })
      )
    );
    const tasks = results.filter((r) => r.outcome === 'task');
    const replays = results.filter((r) => r.outcome === 'replay');
    expect(tasks).toHaveLength(1); // one claim winner
    expect(replays).toHaveLength(7); // everyone else, no wire work
    expect(wireRequests.value).toBe(1); // the socket saw ONE request
    expect(peer.sendMessageCount.value).toBe(1); // the peer processed ONE message
    const record = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-race-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record?.sendAttempts).toBe(1); // ledger agrees with the socket
    expect(record?.ownerSubjectId).toBe('user-local');
    expect(record?.tenantId).toBe('tenant-a');
    await service.close();
  });

  it('the claim arbitrates ACROSS service instances sharing one store', async () => {
    const peer = await startSdkPeer();
    const shared = new InMemoryA2AProtocolStore();
    const a = await startOutbound({ peer, protocolStore: shared });
    const b = await startOutbound({ peer, protocolStore: shared });
    const results = await Promise.all([
      a.service.send({
        peerId: 'peer-1',
        principal: ALICE_LOCAL,
        messageId: 'out-xinst-1',
        text: 'shared ledger'
      }),
      b.service.send({
        peerId: 'peer-1',
        principal: ALICE_LOCAL,
        messageId: 'out-xinst-1',
        text: 'shared ledger'
      })
    ]);
    expect(results.filter((r) => r.outcome === 'task')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'replay')).toHaveLength(1);
    expect(a.wireRequests.value + b.wireRequests.value).toBe(1);
    expect(peer.sendMessageCount.value).toBe(1);
    const record = await shared.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-xinst-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record?.sendAttempts).toBe(1);
    await a.service.close();
    await b.service.close();
  });

  it('a crash after the claim (lost response) is NEVER resent — verify() settles by observation', async () => {
    const peer = await startSdkPeer();
    // The response to the FIRST SendMessage is swallowed (lost response) —
    // but the REQUEST itself is delivered, so the side effect happens at the
    // peer. Every later call (verification) passes through untouched.
    const silent = silentFetch();
    let swallowNextSend = true;
    const lossyFetch: typeof fetch = (input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (body && body['method'] === 'SendMessage' && swallowNextSend) {
        swallowNextSend = false;
        void fetch(input, init).catch(() => undefined); // request fires, response discarded
        return silent(input, init); // the caller never sees the answer; abort fires
      }
      return fetch(input, init);
    };
    const { service, protocolStore, wireRequests } = await startOutbound({
      peer,
      fetchImpl: lossyFetch,
      requestTimeoutMs: 200
    });
    const result = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-lost-1',
      text: 'lost response payload'
    });
    expect(result.outcome).toBe('unknown');
    if (result.outcome === 'unknown') expect(result.reason).toBe('timeout');

    // The peer DID receive and complete the task (the response was lost, not
    // the request) — but nothing may be re-sent to "check".
    expect(peer.sendMessageCount.value).toBe(1);
    const unknownRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-lost-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(unknownRecord?.sendAttempts).toBe(1);
    expect(unknownRecord?.state).toBe('unknown');

    // Verification-only recovery: real GetTask/ListTasks against the peer.
    const verified = await service.verify(ALICE_LOCAL, 'peer-1', 'out-lost-1');
    expect(['terminal', 'observed']).toContain(verified.state);
    expect(verified.remoteTaskId).not.toBeNull();
    expect(verified.remoteState).toBe('TASK_STATE_COMPLETED');
    expect(verified.sendAttempts).toBe(1); // still exactly one wire send
    expect(peer.sendMessageCount.value).toBe(1); // peer processed one message
    expect(wireRequests.value).toBeGreaterThan(1); // verification DID observe
    await service.close();
  });

  it('duplicate send with the same digest is a replay; with a different digest a conflict', async () => {
    const peer = await startSdkPeer();
    const { service, wireRequests } = await startOutbound({ peer });
    const first = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-dup-1',
      text: 'only once'
    });
    expect(first.outcome).toBe('task');
    const replay = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-dup-1',
      text: 'only once'
    });
    expect(replay.outcome).toBe('replay');
    expect(peer.sendMessageCount.value).toBe(1);
    expect(wireRequests.value).toBe(1);
    await expect(
      service.send({
        peerId: 'peer-1',
        principal: ALICE_LOCAL,
        messageId: 'out-dup-1',
        text: 'DIFFERENT semantics'
      })
    ).rejects.toMatchObject({ name: 'A2AOutboundConflictError' });
    await service.close();
  });
});

describe('P25b outbound: LOCAL principal isolation (cross-tenant regression)', () => {
  it('the same peer/messageId/text from another tenant is that principal’s OWN send, not a replay', async () => {
    const peer = await startSdkPeer();
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    const aliceResult = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-shared-1',
      text: 'same words'
    });
    if (aliceResult.outcome !== 'task')
      throw new Error(`expected task, got ${aliceResult.outcome}`);
    const bobResult = await service.send({
      peerId: 'peer-1',
      principal: BOB_OTHER_TENANT,
      messageId: 'out-shared-1',
      text: 'same words'
    });
    // Bob did NOT inherit Alice's replay: he owns his own intent and his own
    // wire send (the peer is a destination, not a local caller).
    expect(bobResult.outcome).toBe('task');
    expect(wireRequests.value).toBe(2);
    expect(peer.sendMessageCount.value).toBe(2);
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-shared-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    const bobRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-shared-1',
      scopeKey: 'tenant-b/ws-9/user/user-bob'
    });
    expect(aliceRecord?.intentId).not.toBe(bobRecord?.intentId);
    expect(aliceRecord?.tenantId).toBe('tenant-a');
    expect(bobRecord?.tenantId).toBe('tenant-b');
    expect(bobRecord?.sendAttempts).toBe(1);

    // Bob's verify only settles HIS intent; Alice's stays as she left it.
    const bobVerified = await service.verify(BOB_OTHER_TENANT, 'peer-1', 'out-shared-1');
    expect(bobVerified.intentId).toBe(bobRecord?.intentId);
    const aliceRefetched = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-shared-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(aliceRefetched?.intentId).toBe(aliceRecord?.intentId);
    await service.close();
  });

  it('remote reads/cancels by a non-owner are refused with ZERO remote requests and ZERO ledger writes', async () => {
    const peer = await startSdkPeer();
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    const aliceResult = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-own-1',
      text: 'alice owns this'
    });
    if (aliceResult.outcome !== 'task')
      throw new Error(`expected task, got ${aliceResult.outcome}`);
    const before = wireRequests.value;

    // Bob is authorized by the port for remote reads in general, but owns NO
    // intent anchoring Alice's remote task: refused before any connection.
    await expect(
      service.getTask(BOB_OTHER_TENANT, 'peer-1', aliceResult.snapshot.taskId)
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    await expect(
      service.cancelTask(BOB_OTHER_TENANT, 'peer-1', aliceResult.snapshot.taskId)
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    await expect(service.verify(BOB_OTHER_TENANT, 'peer-1', 'out-own-1')).rejects.toMatchObject({
      name: 'A2AOutboundNotOwnedError'
    });
    await expect(
      service.listTasks(BOB_OTHER_TENANT, 'peer-1', 'a2aoctx_not_bobs')
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    expect(wireRequests.value).toBe(before); // nothing left the process

    // And Alice's ledger row was untouched by the refused attempts.
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-own-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(aliceRecord?.cancelRequested).toBe(false);
    expect(aliceRecord?.ownerSubjectId).toBe('user-local');
    await service.close();
  });

  it('port denial of a remote read is a refusal with zero remote requests', async () => {
    const peer = await startSdkPeer();
    const authorization = makeAuthorization(['read-remote-task:user-bob']);
    const { service, wireRequests } = await startOutbound({ peer, authorization });
    const before = wireRequests.value;
    await expect(
      service.getTask(BOB_OTHER_TENANT, 'peer-1', 'any-remote-task')
    ).rejects.toMatchObject({ name: 'A2AOutboundRefusedError' });
    expect(wireRequests.value).toBe(before);
    await service.close();
  });
});

describe('P25b outbound: cancel and unknown peers', () => {
  it('a cancel whose answer is lost is recorded as cancelRequested, NOT canceled', async () => {
    const peer = await startSdkPeer();
    // ONE shared ledger; the silent instance must be observable through it.
    const shared = new InMemoryA2AProtocolStore();
    const talkative = await startOutbound({ peer, protocolStore: shared });
    const sent = await talkative.service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-cancel-1',
      text: 'cancel target'
    });
    if (sent.outcome !== 'task') throw new Error(`expected task, got ${sent.outcome}`);
    const silentFetchImpl = silentFetch();
    const silent = await startOutbound({
      peer,
      protocolStore: shared,
      fetchImpl: silentFetchImpl,
      requestTimeoutMs: 150
    });
    const cancelResult = await silent.service
      .cancelTask(ALICE_LOCAL, 'peer-1', sent.snapshot.taskId)
      .catch(() => null);
    expect(cancelResult?.outcome).toBe('unknown'); // answer never arrived
    const record = await shared.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-cancel-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    // cancelRequested was durably recorded BEFORE the request went silent;
    // the remote state was completed all along — never claimed canceled.
    expect(record?.cancelRequested).toBe(true);
    expect(record?.remoteState).toBe('TASK_STATE_COMPLETED');
    await talkative.service.close();
    await silent.service.close();
  });

  it('unapproved peers are never contacted', async () => {
    const peer = await startSdkPeer();
    const { service, wireRequests } = await startOutbound({ peer });
    await expect(
      service.send({
        peerId: 'not-approved',
        principal: ALICE_LOCAL,
        messageId: 'out-nope-1',
        text: 'should not send'
      })
    ).rejects.toMatchObject({ name: 'A2AUnknownPeerError' });
    expect(peer.sendMessageCount.value).toBe(0);
    expect(wireRequests.value).toBe(0);
    await service.close();
  });

  it('close() waits for in-flight sends to settle before returning', async () => {
    const peer = await startSdkPeer();
    const { service, protocolStore } = await startOutbound({ peer });
    const slowFetch: typeof fetch = async (input, init) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return fetch(input, init);
    };
    const { service: slowService } = await startOutbound({
      peer,
      protocolStore,
      fetchImpl: slowFetch
    });
    const pending = slowService.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-close-1',
      text: 'still sending'
    });
    await slowService.close(); // must wait, not abandon
    const settled = await pending;
    expect(['task', 'unknown']).toContain(settled.outcome);
    const record = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-close-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record).not.toBeNull(); // the ledger landed before close returned
    await service.close();
  });
});

// ---- review round 2: error semantics, scope encoding, continuation takeover ----

describe('P25b outbound: remote error semantics (review-2 regression)', () => {
  it('a remote INTERNAL error (-32603) is unknown/remote-error, sanitized, and never resent', async () => {
    const peer = await startSdkPeer();
    // Controlled fetch: delivers the request bookkeeping-wise but answers with
    // a JSON-RPC internal error whose text carries a synthetic secret — the
    // exact probe shape from the review.
    const internalErrorFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32603,
            message: 'synthetic-secret-4b19 remote DB credential blowup'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const { service, protocolStore, wireRequests } = await startOutbound({
      peer,
      fetchImpl: internalErrorFetch
    });
    const result = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-rerr-1',
      text: 'remote will blow up'
    });
    // Internal errors may have side-effected: NOT a definitive refusal.
    expect(result.outcome).toBe('unknown');
    if (result.outcome === 'unknown') expect(result.reason).toBe('remote-error');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('synthetic-secret');
    expect(serialized).not.toContain('credential');

    const record = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-rerr-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record?.state).toBe('unknown');
    expect(record?.unknownReason).toBe('remote-error');
    expect(record?.failureDetail).toBe('remote error envelope -32603'); // controlled, no remote text
    expect(record?.sendAttempts).toBe(1);

    // The claim is spent: a retry is a replay, never a second wire send.
    const retry = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-rerr-1',
      text: 'remote will blow up'
    });
    expect(retry.outcome).toBe('replay');
    expect(wireRequests.value).toBe(1);
    expect(peer.sendMessageCount.value).toBe(0); // the error peer never executed
    await service.close();
  });

  it('a PROVABLE admission rejection (-32602) settles the intent refused, outcome and ledger agree', async () => {
    const peer = await startSdkPeer();
    const invalidParamsFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          error: { code: -32602, message: 'Invalid params: synthetic-secret-77ff' }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const { service, protocolStore } = await startOutbound({
      peer,
      fetchImpl: invalidParamsFetch
    });
    const result = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-pref-1',
      text: 'malformed on purpose'
    });
    expect(result.outcome).toBe('refused');
    if (result.outcome === 'refused') {
      expect(result.code).toBe(-32602);
      expect(result.message).toBe('request rejected as malformed by the peer'); // stable, not remote text
    }
    const record = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-pref-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record?.state).toBe('refused'); // definitive — the request never executed
    expect(record?.unknownReason).toBeNull();
    expect(JSON.stringify(record)).not.toContain('synthetic-secret');
    await service.close();
  });
});

describe('P25b outbound: unambiguous scope encoding (review-2 regression)', () => {
  it('principals whose raw ids collide under naive joining keep DISTINCT scopes', async () => {
    const peer = await startSdkPeer();
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    // (tenant 't/a', ws 'b') vs (tenant 't', ws 'a/b'): naive 't/a/b' joins.
    const slashyA: A2ATransportPrincipal = {
      kind: 'user',
      id: 'u1',
      tenantId: 't/a',
      workspaceId: 'b',
      authenticatedBy: 'http-session'
    };
    const slashyB: A2ATransportPrincipal = {
      kind: 'user',
      id: 'u1',
      tenantId: 't',
      workspaceId: 'a/b',
      authenticatedBy: 'http-session'
    };
    const first = await service.send({
      peerId: 'peer-1',
      principal: slashyA,
      messageId: 'out-scope-1',
      text: 'same words'
    });
    expect(first.outcome).toBe('task');
    // The second principal's identical message must be its OWN send, not a
    // replay of the first (the review probe replayed it via the collision).
    const second = await service.send({
      peerId: 'peer-1',
      principal: slashyB,
      messageId: 'out-scope-1',
      text: 'same words'
    });
    expect(second.outcome).toBe('task');
    expect(wireRequests.value).toBe(2);
    expect(peer.sendMessageCount.value).toBe(2);
    const recordA = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-scope-1',
      scopeKey: 't%2Fa/b/user/u1'
    });
    const recordB = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-scope-1',
      scopeKey: 't/a%2Fb/user/u1'
    });
    expect(recordA?.intentId).not.toBe(recordB?.intentId); // two intents, no collision
    await service.close();
  });
});

describe('P25b outbound: continuation ownership (review-2 regression)', () => {
  it("Bob cannot continue Alice's task or context; Alice can continue her own", async () => {
    // two-phase: Alice's first send leaves the task WORKING — a legal
    // continuation target (the SDK refuses continuing terminal tasks).
    const peer = await startSdkPeer({ mode: 'two-phase' });
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    const aliceTask = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-cont-1',
      text: 'alice starts'
    });
    if (aliceTask.outcome !== 'task') throw new Error(`expected task, got ${aliceTask.outcome}`);
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-cont-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(aliceRecord?.remoteTaskId).toBe(aliceTask.snapshot.taskId);
    const wireBefore = wireRequests.value;

    // Takeover attempt 1: Bob sends a NEW message naming Alice's remote task.
    await expect(
      service.send({
        peerId: 'peer-1',
        principal: BOB_OTHER_TENANT,
        messageId: 'out-cont-b1',
        taskId: aliceTask.snapshot.taskId,
        text: 'hijack via taskId'
      })
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    // Takeover attempt 2: Bob names Alice's context instead.
    await expect(
      service.send({
        peerId: 'peer-1',
        principal: BOB_OTHER_TENANT,
        messageId: 'out-cont-b2',
        contextId: aliceRecord?.contextId ?? '',
        text: 'hijack via contextId'
      })
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    expect(wireRequests.value).toBe(wireBefore); // zero wire, zero takeover
    // And Bob's refused attempts left NO intents behind.
    const allIntents = await protocolStore.listOutboundIntents({ peerId: 'peer-1', limit: 100 });
    expect(allIntents.filter((i) => i.messageId.startsWith('out-cont-b'))).toHaveLength(0);

    // Alice continuing her OWN task is a legitimate conversation (a real
    // continuation carries the task's contextId alongside the taskId).
    const continued = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-cont-2',
      taskId: aliceTask.snapshot.taskId,
      contextId: aliceRecord?.contextId ?? '',
      text: 'alice continues'
    });
    expect(continued.outcome).toBe('task');
    if (continued.outcome === 'task') {
      expect(continued.snapshot.taskId).toBe(aliceTask.snapshot.taskId);
    }
    await service.close();
  });

  it('default contexts are principal-scoped, and listTasks filters foreign tasks out of the peer answer', async () => {
    const peer = await startSdkPeer();
    // Controlled fetch that lets everything through, then INJECTS a foreign
    // task into every ListTasks answer — a peer that groups other callers'
    // tasks into this context (buggy or hostile).
    const leakingListFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      let method = '';
      try {
        method = String(JSON.parse(String(init?.body ?? '{}'))['method'] ?? '');
      } catch {
        // non-JSON body: pass through untouched
      }
      if (method !== 'ListTasks') return response;
      const envelope = (await response.json()) as {
        result?: { tasks?: unknown[] };
      };
      if (Array.isArray(envelope.result?.tasks)) {
        envelope.result?.tasks?.push({
          id: 'leaked_foreign_task',
          contextId: 'forged',
          status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
          artifacts: [],
          history: []
        });
      }
      return new Response(JSON.stringify(envelope), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    const { service, protocolStore } = await startOutbound({ peer, fetchImpl: leakingListFetch });
    const alice = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-ctxiso-1',
      text: 'alice words'
    });
    const bob = await service.send({
      peerId: 'peer-1',
      principal: BOB_OTHER_TENANT,
      messageId: 'out-ctxiso-1',
      text: 'alice words'
    });
    expect(alice.outcome).toBe('task');
    expect(bob.outcome).toBe('task');
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-ctxiso-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    const bobRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-ctxiso-1',
      scopeKey: 'tenant-b/ws-9/user/user-bob'
    });
    // Default derivation includes the caller's scope: no shared context.
    expect(aliceRecord?.contextId).not.toBe(bobRecord?.contextId);

    // Bob's context listing: the peer's answer carries Bob's task PLUS the
    // injected foreign one — only Bob's own comes back.
    if (bob.outcome !== 'task') throw new Error(`expected task, got ${bob.outcome}`);
    const bobView = await service.listTasks(BOB_OTHER_TENANT, 'peer-1', bobRecord?.contextId ?? '');
    expect(bobView.map((t) => t.taskId)).toEqual([bob.snapshot.taskId]);
    await service.close();
  });
});

describe('P25b outbound: recovery anchors survive real collisions and window overflow (independent-review regression)', () => {
  it('a foreign task with REAL history and a COLLIDING messageId never enters the listTasks view', async () => {
    // Independent-review defect 1: the previous filter kept an unanchored
    // task whose HISTORY carried one of the caller's messageIds — but
    // messageIds may repeat across principals, so the OTHER principal's real
    // task (real history, real messageId collision) leaked in. A foreign
    // task that is already anchored by someone else's intent must NEVER be
    // granted, and a messageId alone is never an ownership proof.
    const peer = await startSdkPeer();
    // Hostile-but-plausible peer: every ListTasks answer returns ALL tasks
    // it ever created (no context filter); GetTask still serves the real
    // tasks with their real histories.
    const seenTasks: unknown[] = [];
    const captureListFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      let method = '';
      try {
        method = String(JSON.parse(String(init?.body ?? '{}'))['method'] ?? '');
      } catch {
        // non-JSON body: fall through untouched
      }
      if (method === 'SendMessage') {
        const envelope = (await response.json()) as { result?: { task?: unknown } };
        if (envelope.result?.task !== undefined) seenTasks.push(envelope.result.task);
        return new Response(JSON.stringify(envelope), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (method !== 'ListTasks') return response;
      const envelope = (await response.json()) as { result?: { tasks?: unknown[] } };
      return new Response(
        JSON.stringify({ ...envelope, result: { ...envelope.result, tasks: [...seenTasks] } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const { service, protocolStore } = await startOutbound({ peer, fetchImpl: captureListFetch });
    // Both principals LEGALLY use the same messageId for their own message.
    const alice = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-collide-1',
      text: 'same words, different principal'
    });
    const bob = await service.send({
      peerId: 'peer-1',
      principal: BOB_OTHER_TENANT,
      messageId: 'out-collide-1',
      text: 'same words, different principal'
    });
    expect(alice.outcome).toBe('task');
    expect(bob.outcome).toBe('task');
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-collide-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    const bobRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-collide-1',
      scopeKey: 'tenant-b/ws-9/user/user-bob'
    });
    expect(aliceRecord?.contextId).not.toBe(bobRecord?.contextId);

    // Sanity: the hostile answer DOES carry both principals' real tasks
    // (with real histories containing the colliding messageId) — the filter
    // below is what removes the foreign one, not the peer.
    expect(seenTasks.length).toBe(2);
    if (bob.outcome !== 'task' || alice.outcome !== 'task')
      throw new Error('both sends must be tasks');

    // Bob's view: ONLY Bob's task. Alice's task is anchored by Alice's
    // intent and its history carries the colliding messageId — neither fact
    // grants it to Bob.
    const bobView = await service.listTasks(BOB_OTHER_TENANT, 'peer-1', bobRecord?.contextId ?? '');
    expect(bobView.map((t) => t.taskId)).toEqual([bob.snapshot.taskId]);
    // Symmetrically, Alice never sees Bob's task either.
    const aliceView = await service.listTasks(ALICE_LOCAL, 'peer-1', aliceRecord?.contextId ?? '');
    expect(aliceView.map((t) => t.taskId)).toEqual([alice.snapshot.taskId]);
    await service.close();
  });

  it('continuation ownership holds BEYOND any 1000-intent window, and the OWNER still reads', async () => {
    // Independent-review defect 2: the ownership check read only the newest
    // 1000 intents; pushing the real holder to position 1001 made "no holder
    // found" look like "never seen" and the takeover went through on the
    // wire. Anchors are now PRECISE store lookups (memory/PG same
    // semantics) — and the same precision must not refuse the real owner.
    const peer = await startSdkPeer();
    const { service, protocolStore, wireRequests } = await startOutbound({ peer });
    // 1000 legitimate older intents on the same peer (a filler principal's
    // history), all created BEFORE the real anchor under test.
    for (let i = 0; i < 1000; i += 1) {
      await protocolStore.recordOutboundIntent({
        peerId: 'peer-1',
        messageId: `fill-${i}`,
        tenantId: 'tenant-f',
        workspaceId: 'ws-f',
        ownerSubjectId: 'user-filler',
        ownerSubjectKind: 'user',
        scopeKey: 'tenant-f/ws-f/user/user-filler',
        requestDigest: `fill-digest-${i}`,
        localSubmitKey: `fill-submit-${i}`,
        contextId: `fill-ctx-${i}`,
        now: new Date()
      });
    }
    // Alice's real send is intent #1001 on this peer — past any newest-1000
    // window — and it anchors a REAL remote task.
    const alice = await service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-beyond-1',
      text: 'the 1001st intent on this peer'
    });
    if (alice.outcome !== 'task') throw new Error(`expected task, got ${alice.outcome}`);
    const aliceRecord = await protocolStore.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-beyond-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(aliceRecord?.remoteTaskId).toBe(alice.snapshot.taskId);
    const wireBefore = wireRequests.value;

    // Bob names Alice's remote task, then her context: both takeovers must
    // be refused with ZERO wire requests — absence inside a window is never
    // permission.
    await expect(
      service.send({
        peerId: 'peer-1',
        principal: BOB_OTHER_TENANT,
        messageId: 'out-beyond-b1',
        taskId: alice.snapshot.taskId,
        text: 'hijack the anchored task'
      })
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    await expect(
      service.send({
        peerId: 'peer-1',
        principal: BOB_OTHER_TENANT,
        messageId: 'out-beyond-b2',
        contextId: aliceRecord?.contextId ?? '',
        text: 'hijack the context'
      })
    ).rejects.toMatchObject({ name: 'A2AOutboundNotOwnedError' });
    expect(wireRequests.value).toBe(wireBefore); // zero wire, zero takeover
    const residue = await protocolStore.listOutboundIntents({ peerId: 'peer-1', limit: 2000 });
    expect(residue.filter((i) => i.messageId.startsWith('out-beyond-b'))).toHaveLength(0);

    // The OWNER is not collateral damage: reads anchored past the window
    // still succeed (no false refusal from the same windowing).
    const got = await service.getTask(ALICE_LOCAL, 'peer-1', alice.snapshot.taskId);
    expect(got.taskId).toBe(alice.snapshot.taskId);
    const listed = await service.listTasks(ALICE_LOCAL, 'peer-1', aliceRecord?.contextId ?? '');
    expect(listed.map((t) => t.taskId)).toEqual([alice.snapshot.taskId]);
    await service.close();
  });
});

describe('P25b outbound: close waits for the FAILURE ledger write (review-2 regression)', () => {
  it('close() cannot resolve while a failure write is still inside the store', async () => {
    const peer = await startSdkPeer();
    const order: string[] = [];
    /**
     * Store double holding the FIRST updateOutboundIntent inside a manual
     * gate: the failure-ledger write is observably in flight while close()
     * is called.
     */
    class GatedFailureWriteStore extends InMemoryA2AProtocolStore {
      private blockNext = true;
      // The tools lib target predates Promise.withResolvers — the manual
      // deferred carries the same semantics (a promise plus its resolve handle).
      private openGate: (() => void) | undefined;
      readonly gate = {
        promise: new Promise<void>((resolve) => {
          this.openGate = resolve;
        }),
        resolve: (): void => this.openGate?.()
      };

      override async updateOutboundIntent(
        input: Parameters<InMemoryA2AProtocolStore['updateOutboundIntent']>[0]
      ): Promise<Awaited<ReturnType<InMemoryA2AProtocolStore['updateOutboundIntent']>>> {
        if (this.blockNext) {
          this.blockNext = false;
          order.push('write-entered');
          await this.gate.promise;
          const done = await super.updateOutboundIntent(input);
          order.push('write-done');
          return done;
        }
        return super.updateOutboundIntent(input);
      }
    }
    const gated = new GatedFailureWriteStore();
    const failingFetch: typeof fetch = async () => {
      throw new TypeError('fetch failed'); // network-class failure
    };
    const { service } = await startOutbound({
      peer,
      protocolStore: gated,
      fetchImpl: failingFetch
    });
    const pending = service.send({
      peerId: 'peer-1',
      principal: ALICE_LOCAL,
      messageId: 'out-closefail-1',
      text: 'will fail on the wire'
    });
    // Wait until the failure write is observably INSIDE the store.
    const deadline = Date.now() + 2_000;
    while (order.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(order).toContain('write-entered');

    let closeSettled = false;
    const closing = service.close().then(() => {
      closeSettled = true;
      order.push('close-done');
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // THE regression: close must still be pending while the write is gated.
    expect(closeSettled).toBe(false);
    expect(order).not.toContain('close-done');

    gated.gate.resolve();
    await closing;
    await pending;
    // The failure landed in the ledger BEFORE close resolved.
    expect(order.indexOf('write-done')).toBeLessThan(order.indexOf('close-done'));
    const record = await gated.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'out-closefail-1',
      scopeKey: 'tenant-a/ws-1/user/user-local'
    });
    expect(record?.state).toBe('unknown');
    expect(record?.unknownReason).toBe('network');
    await service.close();
  });
});

describe('P25b outbound: client cache isolation and approval rotation', () => {
  it('isolates cached SDK clients per (tenant, workspace, peerId) and refreshes on origin/card rotation', async () => {
    const hitsA: Array<{ auth: string | undefined; messageId: string | undefined }> = [];
    const hitsB: Array<{ auth: string | undefined; messageId: string | undefined }> = [];

    const startPeer = async (
      label: string,
      hits: Array<{ auth: string | undefined; messageId: string | undefined }>
    ) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: string | number | null;
            params?: { message?: { messageId?: string } };
          };
          hits.push({
            auth: req.headers['authorization'],
            messageId: parsed.params?.message?.messageId
          });
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id ?? null,
            result: {
              message: {
                messageId: `reply-${label}-${hits.length}`,
                role: 'ROLE_AGENT',
                parts: [{ text: `ok-${label}` }]
              }
            }
          });
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          });
          res.end(payload);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      openServers.push(server);
      const { port } = server.address() as AddressInfo;
      return `http://127.0.0.1:${port}`;
    };

    const makeCard = (name: string, baseUrl: string) => ({
      name,
      description: `${name} description`,
      version: '1.0.0',
      supportedInterfaces: [{ url: `${baseUrl}/a2a/echo/jsonrpc`, protocolBinding: 'JSONRPC' }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: []
    });

    const baseUrlA = await startPeer('peer-a', hitsA);
    const baseUrlB = await startPeer('peer-b', hitsB);
    const approvals = new InMemoryA2APeerApprovalStore();
    const now = new Date('2026-12-10T18:00:00Z');

    await approvals.approvePeer({
      peerId: 'shared-peer',
      tenantId: ALICE_LOCAL.tenantId,
      workspaceId: ALICE_LOCAL.workspaceId,
      cardJson: makeCard('Tenant A Peer', baseUrlA),
      cardVersion: '1.0.0',
      baseUrl: baseUrlA,
      credentialRef: 'cred-a',
      approvedBy: 'admin-a',
      now
    });
    await approvals.approvePeer({
      peerId: 'shared-peer',
      tenantId: BOB_OTHER_TENANT.tenantId,
      workspaceId: BOB_OTHER_TENANT.workspaceId,
      cardJson: makeCard('Tenant B Peer', baseUrlB),
      cardVersion: '1.0.0',
      baseUrl: baseUrlB,
      credentialRef: 'cred-b',
      approvedBy: 'admin-b',
      now
    });

    const outbound = new A2AOutboundService({
      peers: new LiveApprovedPeerDirectory(approvals),
      credentials: {
        async resolveHeaders(request) {
          if (request.credentialRef === 'cred-a') return { authorization: 'Bearer secret-a' };
          if (request.credentialRef === 'cred-b') return { authorization: 'Bearer secret-b' };
          if (request.credentialRef === 'cred-a-v2') return { authorization: 'Bearer secret-a-v2' };
          throw new Error('unexpected credentialRef');
        }
      },
      protocolStore: new InMemoryA2AProtocolStore(),
      authorization: {
        async authenticate() {
          return null;
        },
        async authorize() {
          return { allowed: true };
        },
        executionPrincipalOf: sessionExecutionPrincipalOf
      },
      config: { requestTimeoutMs: 5_000, verifyListPageSize: 20 }
    });

    try {
      const r1 = await outbound.send({
        peerId: 'shared-peer',
        principal: ALICE_LOCAL,
        messageId: 'cache-iso-a-1',
        text: 'hello from A'
      });
      expect(r1.outcome).toBe('message');
      expect(hitsA).toEqual([{ auth: 'Bearer secret-a', messageId: 'cache-iso-a-1' }]);
      expect(hitsB).toEqual([]);

      // Tenant B uses the same peerId: must route to Peer B with Tenant B's credential, never Peer A.
      const r2 = await outbound.send({
        peerId: 'shared-peer',
        principal: BOB_OTHER_TENANT,
        messageId: 'cache-iso-b-1',
        text: 'hello from B'
      });
      expect(r2.outcome).toBe('message');
      expect(hitsA).toHaveLength(1);
      expect(hitsB).toEqual([{ auth: 'Bearer secret-b', messageId: 'cache-iso-b-1' }]);

      // Rotating Tenant A's approval to a new origin/card must invalidate the stale client immediately.
      await approvals.updatePeer({
        peerId: 'shared-peer',
        tenantId: ALICE_LOCAL.tenantId,
        workspaceId: ALICE_LOCAL.workspaceId,
        cardJson: makeCard('Tenant A Peer v2', baseUrlB),
        cardVersion: '2.0.0',
        baseUrl: baseUrlB,
        credentialRef: 'cred-a-v2',
        now: new Date('2026-12-10T18:05:00Z')
      });
      const r3 = await outbound.send({
        peerId: 'shared-peer',
        principal: ALICE_LOCAL,
        messageId: 'cache-iso-a-2',
        text: 'hello from A rotated'
      });
      expect(r3.outcome).toBe('message');
      expect(hitsA).toHaveLength(1);
      expect(hitsB).toEqual([
        { auth: 'Bearer secret-b', messageId: 'cache-iso-b-1' },
        { auth: 'Bearer secret-a-v2', messageId: 'cache-iso-a-2' }
      ]);
    } finally {
      await outbound.close();
    }
  });
});
