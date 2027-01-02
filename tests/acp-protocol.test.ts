import { afterEach, describe, expect, it } from 'vitest';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { ClientConnection, SessionNotification } from '@agentclientprotocol/sdk';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities,
  createRunHistoryReader,
  type DriverTranscriptEntry,
  type ModelClient,
  type ModelResponse
} from '@keeco/agent-runtime';
import {
  ACP_ERROR,
  AcpAgentRole,
  InMemoryAcpProtocolStore,
  agentTurnSubmitKey,
  executionPrincipalFromTransport,
  type AcpAuthorizationPort,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

/**
 * P25c agent-role protocol contract, SDK LOOPBACK: the official
 * @agentclientprotocol/sdk@1.4.0 client app talks to our agent role through
 * ndJsonStream over in-process byte pipes (both codec sides real, no network).
 * This is the SDK-loopback direction — it does NOT prove interop with an
 * independent implementation; that is tests/integration/acp-interop.test.ts.
 * Every turn binds to a REAL AgentRunService run (deterministic test models
 * only, never providers).
 */

const ALICE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};
const BOB: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-bob',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};

const CWD = '/tmp/keeco-acp-test';

interface Policy {
  /** Deny rules: `"<op-kind>"`; default allow. Mutable by tests (revocation). */
  denied?: string[];
  /** Optional async hook run during authorize() to coordinate concurrency tests. */
  onAuthorize?: (operation: { kind: string }) => Promise<void> | void;
}

/** Deterministic test model capturing the FULL transcript each model call sees. */
function capturingModel(replyOf: (prompt: string, index: number) => string): {
  model: ModelClient;
  prompts: string[];
  transcripts: DriverTranscriptEntry[][];
} {
  const prompts: string[] = [];
  const transcripts: DriverTranscriptEntry[][] = [];
  return {
    prompts,
    transcripts,
    model: {
      id: 'capturing-test-model',
      async generate(request) {
        transcripts.push(request.transcript.map((entry) => ({ ...entry })));
        // The LAST user entry is THIS run's own prompt; earlier ones are
        // run-history context.
        const users = request.transcript.filter((entry) => entry.role === 'user');
        const user = users[users.length - 1]?.content ?? '';
        prompts.push(user);
        return { content: replyOf(user, prompts.length - 1), toolCalls: [] };
      }
    }
  };
}

/**
 * Scripted model for role-preservation runs: a call whose transcript ends
 * with the user turn emits a real test.echo tool call; the next call (after
 * the tool result lands) answers with the final text. History-aware: it
 * decides on the LAST entry, so prior-turn tool entries in history do not
 * masquerade as this turn's reply.
 */
function toolCallingModel(finalOf: (prompt: string) => string): {
  model: ModelClient;
  transcripts: DriverTranscriptEntry[][];
} {
  const transcripts: DriverTranscriptEntry[][] = [];
  return {
    transcripts,
    model: {
      id: 'tool-calling-test-model',
      async generate(request): Promise<ModelResponse> {
        transcripts.push(request.transcript.map((entry) => ({ ...entry })));
        const last = request.transcript[request.transcript.length - 1];
        const users = request.transcript.filter((entry) => entry.role === 'user');
        if (last?.role !== 'tool')
          return {
            content: 'assistant-needs-the-tool',
            toolCalls: [
              { id: 'call-echo-1', name: 'test.echo', arguments: '{"text":"tool-input"}' }
            ]
          };
        return { content: finalOf(users[users.length - 1]?.content ?? ''), toolCalls: [] };
      }
    }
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

function makeAuthorization(policy: Policy): AcpAuthorizationPort {
  return {
    async authenticate({ metadata }) {
      const token = metadata['token'] ?? '';
      if (token === 'alice') return ALICE;
      if (token === 'bob') return BOB;
      return null;
    },
    async authorize(_principal, operation) {
      await policy.onAuthorize?.(operation);
      if ((policy.denied ?? []).includes(operation.kind)) {
        return { allowed: false, code: 'policy-denied', message: `denied ${operation.kind}` };
      }
      return { allowed: true };
    },
    executionPrincipalOf: executionPrincipalFromTransport
  };
}

interface Harness {
  readonly runService: AgentRunService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryAcpProtocolStore;
  readonly role: AcpAgentRole;
}

function makeHarness(options: {
  model?: ModelClient;
  policy?: Policy;
  tools?: readonly string[];
  /** Configures a SubmissionResolver that fails closed (production mode). */
  refuseSubmissions?: boolean;
  /** H2: wire the E01 history authority (default true). */
  history?: boolean;
}): Harness {
  const runStore = new InMemoryRunStore();
  const model = options.model ?? capturingModel(() => 'acp-loopback-reply').model;
  const history = options.history === undefined ? true : options.history;
  const reader = history ? createRunHistoryReader(runStore) : null;
  const runService = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'acp-protocol-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000,
    ...(reader ? { history: reader } : {}),
    ...(options.refuseSubmissions
      ? {
          // A configured resolver IS production mode: its fail-closed
          // refusal must surface through the adapter as SUBMISSION_REFUSED.
          resolver: {
            resolveForSubmission: async () =>
              ({
                ok: false,
                reason: 'missing_service',
                message: 'test dependency unavailable'
              }) as const
          }
        }
      : {})
  });
  const protocolStore = new InMemoryAcpProtocolStore();
  const role = new AcpAgentRole({
    authorization: makeAuthorization(options.policy ?? {}),
    runService,
    runStore,
    protocolStore,
    ...(reader ? { history: reader } : { history: null }),
    executionScope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    config: {
      agentInfo: { name: 'keeco-acp-test', version: '0.0.0' },
      profile: { agentKey: 'acp-test', tools: options.tools ?? ['test.echo'], agent: null },
      pollIntervalMs: 20,
      kickExecution: () => void runService.drain(50)
    }
  });
  return { runService, runStore, protocolStore, role };
}

interface Loopback {
  readonly clientConn: ClientConnection;
  readonly updates: SessionNotification[];
  initialize(): Promise<unknown>;
}

const openLoopback = async (harness: Harness, token: string): Promise<Loopback> => {
  const agentConnection = await harness.role.openConnection({
    transport: 'stdio:loopback',
    metadata: { token }
  });
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  agentConnection.serve(ndJsonStream(agentToClient.writable, clientToAgent.readable));
  const updates: SessionNotification[] = [];
  const app = client({ name: 'acp-test-client' });
  app.onNotification(methods.client.session.update, (ctx) => {
    updates.push(ctx.params);
  });
  const clientConn = app.connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
  return {
    clientConn,
    updates,
    initialize: () =>
      clientConn.agent.request(methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'acp-test-client', version: '0.0.0' }
      })
  };
};

/** Captures a rejected JSON-RPC response as {code, message, data}. */
async function rpcError(promise: Promise<unknown>): Promise<{
  code: number | undefined;
  message: string;
  data: unknown;
}> {
  try {
    await promise;
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown; data?: unknown };
    return {
      code: typeof candidate.code === 'number' ? candidate.code : undefined,
      message: String(candidate.message ?? error),
      data: candidate.data
    };
  }
  throw new Error('expected the request to fail, but it succeeded');
}

const newSession = (loopback: Loopback, cwd = CWD) =>
  loopback.clientConn.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });

const prompt = (loopback: Loopback, sessionId: string, text: string) =>
  loopback.clientConn.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }]
  });

const agentTextOf = (updates: readonly SessionNotification[]): string =>
  updates
    .filter(
      (notification) =>
        notification.update.sessionUpdate === 'agent_message_chunk' &&
        notification.update.content.type === 'text'
    )
    .map((notification) => {
      const update = notification.update;
      return update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
        ? update.content.text
        : '';
    })
    .join('');

async function until(assertion: () => boolean | Promise<boolean>, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await assertion()) return;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('ACP agent role over SDK loopback (P25c item 2)', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  it('serves a successful two-turn session, each turn bound to its own real run', async () => {
    const capture = capturingModel((_prompt, index) => (index === 0 ? 'reply-one' : 'reply-two'));
    const harness = makeHarness({ model: capture.model });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    const initialized = (await loopback.initialize()) as {
      protocolVersion: number;
      agentCapabilities: { loadSession?: boolean; sessionCapabilities?: Record<string, unknown> };
      agentInfo: { name: string };
    };
    expect(initialized.protocolVersion).toBe(1);
    expect(initialized.agentCapabilities.loadSession).toBe(true);
    expect(initialized.agentCapabilities.sessionCapabilities?.['resume']).toBeDefined();
    expect(initialized.agentCapabilities.sessionCapabilities?.['close']).toBeDefined();
    expect(initialized.agentInfo.name).toBe('keeco-acp-test');

    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const first = (await prompt(loopback, sessionId, 'question-one')) as { stopReason: string };
    expect(first.stopReason).toBe('end_turn');
    expect(agentTextOf(loopback.updates)).toContain('reply-one');
    const beforeSecond = loopback.updates.length;

    const second = (await prompt(loopback, sessionId, 'question-two')) as { stopReason: string };
    expect(second.stopReason).toBe('end_turn');
    expect(agentTextOf(loopback.updates.slice(beforeSecond))).toContain('reply-two');

    // H2: turn 2's LEDGER prompt is the CURRENT user content only; the prior
    // turn arrives as run-history REFERENCES and the model call sees the prior
    // run's OWN ledger transcript role-preserving — never a "User:/Assistant:"
    // text flattening. E01 driver contract (agent-runtime, 2026-09-19
    // rebuild): a no-tool round's final reply lands in run.output AND is now
    // projected for LATER turns as one DERIVED assistant entry appended after
    // the run's own transcript (the ledger row itself is never rewritten;
    // session/load still projects from run.output).
    expect(capture.prompts[1]).toBe('question-two');
    expect(capture.transcripts[1]!.map((entry) => entry.role)).toEqual([
      'user',
      'assistant',
      'user'
    ]);
    expect(capture.transcripts[1]!.map((entry) => entry.content)).toEqual([
      'question-one',
      'reply-one',
      'question-two'
    ]);

    // Two turns → two DISTINCT runs in the real ledger.
    const runs = await harness.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 10 }
    );
    expect(runs).toHaveLength(2);
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns).toHaveLength(2);
    expect(new Set(turns.map((turn) => turn.runId)).size).toBe(2);
    expect(turns.every((turn) => turn.state === 'succeeded')).toBe(true);
  });

  it('rejects protocol version mismatch and double initialize with explicit errors', async () => {
    const harness = makeHarness({});
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');

    const bad = await rpcError(
      loopback.clientConn.agent.request(methods.agent.initialize, {
        protocolVersion: 2,
        clientCapabilities: {},
        clientInfo: { name: 'acp-test-client', version: '0.0.0' }
      })
    );
    expect(bad.message).toMatch(/protocolVersion/);
    expect(bad.code).toBe(-32600);

    // The failed handshake leaves nothing poisoned: a correct initialize
    // succeeds, and only the SECOND initialize is refused.
    await loopback.initialize();
    const again = await rpcError(loopback.initialize());
    expect(again.message).toMatch(/已完成/);
  });

  it('refuses session methods before initialize and sessions without a principal', async () => {
    const harness = makeHarness({});
    closers.push(() => harness.role.close());

    const notInitialized = await openLoopback(harness, 'alice');
    const early = await rpcError(newSession(notInitialized));
    expect(early.message).toMatch(/必须先完成 initialize/);
    expect(early.code).toBe(ACP_ERROR.UNINITIALIZED);

    // Unauthenticated connection: the handshake itself is allowed, sessions
    // are not — and clientInfo/metadata NEVER mint a principal.
    const stranger = await openLoopback(harness, 'stranger');
    await stranger.clientConn.agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'user-alice', version: '0.0.0' }
    });
    const unauthenticated = await rpcError(newSession(stranger));
    expect(unauthenticated.message).toMatch(/已认证主体/);
    expect(unauthenticated.code).toBe(-32000);
  });

  it('isolates principals: bob cannot prompt, load or resume alice’s session', async () => {
    const harness = makeHarness({});
    closers.push(() => harness.role.close());
    const alice = await openLoopback(harness, 'alice');
    await alice.initialize();
    const { sessionId } = (await newSession(alice)) as { sessionId: string };
    await prompt(alice, sessionId, 'alice-only');

    const bob = await openLoopback(harness, 'bob');
    await bob.initialize();
    for (const failing of [
      () => prompt(bob, sessionId, 'bob-intrusion'),
      () =>
        bob.clientConn.agent.request(methods.agent.session.load, {
          sessionId,
          cwd: CWD,
          mcpServers: []
        }),
      () =>
        bob.clientConn.agent.request(methods.agent.session.resume, {
          sessionId,
          cwd: CWD
        })
    ]) {
      const error = await rpcError(failing());
      expect(error.message).toMatch(/not found/i);
      expect(error.code).toBe(-32002);
    }

    // Bob's own session on the same role works — isolation, not a wedge.
    const own = (await newSession(bob)) as { sessionId: string };
    const ownReply = (await prompt(bob, own.sessionId, 'bob-question')) as { stopReason: string };
    expect(ownReply.stopReason).toBe('end_turn');
  });

  it('serializes per-session turns: one concurrent prompt wins, the other gets SESSION_BUSY', async () => {
    const harness = makeHarness({ model: delayedModel(300, 'busy-test-reply') });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };

    const first = prompt(loopback, sessionId, 'first-question');
    const second = rpcError(prompt(loopback, sessionId, 'second-question'));
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect((firstOutcome as { stopReason: string }).stopReason).toBe('end_turn');
    expect(secondOutcome.message).toMatch(/进行中的回合/);
    expect(secondOutcome.code).toBe(ACP_ERROR.SESSION_BUSY);

    const runs = await harness.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 10 }
    );
    expect(runs).toHaveLength(1);
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.state).toBe('succeeded');

    // The session is not stuck: the next turn proceeds.
    const third = (await prompt(loopback, sessionId, 'third-question')) as { stopReason: string };
    expect(third.stopReason).toBe('end_turn');
  });

  it('lets the run ledger dedup: same key+digest reuses the run, different digest conflicts', async () => {
    const capture = capturingModel(() => 'ledger-reply');
    const harness = makeHarness({ model: capture.model });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();

    // Part A — a replica already submitted the EXACT turn (same derived key,
    // same prompt content): the prompt path must bind to that run, not
    // create a second one.
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const pre = await harness.runService.submit(
      {
        idempotencyKey: agentTurnSubmitKey(`a:${sessionId}`, 1),
        prompt: 'dedup-question',
        tools: ['test.echo']
      },
      { principal: executionPrincipalFromTransport(ALICE), agent: null }
    );
    expect(pre.outcome).toBe('created');
    await harness.runService.drain(50);
    const duplicate = (await prompt(loopback, sessionId, 'dedup-question')) as {
      stopReason: string;
    };
    expect(duplicate.stopReason).toBe('end_turn');
    expect(agentTextOf(loopback.updates)).toContain('ledger-reply');
    const runs = await harness.runStore.listRuns(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      { limit: 10 }
    );
    expect(runs).toHaveLength(1);

    // Part B — same derived key would collide with a DIFFERENT digest: the
    // run ledger refuses (conflict) and the turn is honestly refused.
    const conflictSession = (await newSession(loopback)) as { sessionId: string };
    await harness.runService.submit(
      {
        idempotencyKey: agentTurnSubmitKey(`a:${conflictSession.sessionId}`, 1),
        prompt: 'different-content',
        tools: ['test.echo']
      },
      { principal: executionPrincipalFromTransport(ALICE), agent: null }
    );
    const conflict = await rpcError(prompt(loopback, conflictSession.sessionId, 'other-content'));
    expect(conflict.code).toBe(ACP_ERROR.IDEMPOTENCY_CONFLICT);
    const conflictTurns = await harness.protocolStore.listTurns(`a:${conflictSession.sessionId}`);
    expect(conflictTurns[0]?.state).toBe('refused');
  });

  it('revalidates authorization per prompt: revocation blocks mid-session, re-allow recovers', async () => {
    const policy: Policy = { denied: [] };
    const harness = makeHarness({ policy });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };

    const before = (await prompt(loopback, sessionId, 'turn-one')) as { stopReason: string };
    expect(before.stopReason).toBe('end_turn');

    policy.denied!.push('session-prompt');
    const denied = await rpcError(prompt(loopback, sessionId, 'turn-two'));
    expect(denied.code).toBe(ACP_ERROR.FORBIDDEN);
    expect(denied.message).toMatch(/禁止/);

    policy.denied!.length = 0;
    const after = (await prompt(loopback, sessionId, 'turn-three')) as { stopReason: string };
    expect(after.stopReason).toBe('end_turn');
  });

  it('surfaces real run-submission refusal as a protocol error without wedging the session', async () => {
    // A configured SubmissionResolver failing closed (missing_service) is
    // the REAL production refusal path: it must reach the peer as
    // SUBMISSION_REFUSED — and later turns are still deterministically
    // refused, never silently accepted.
    const harness = makeHarness({ refuseSubmissions: true });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };

    const refused = await rpcError(prompt(loopback, sessionId, 'any-question'));
    expect(refused.code).toBe(ACP_ERROR.SUBMISSION_REFUSED);
    const refusedAgain = await rpcError(prompt(loopback, sessionId, 'another-question'));
    expect(refusedAgain.code).toBe(ACP_ERROR.SUBMISSION_REFUSED);
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns.map((turn) => turn.state)).toEqual(['refused', 'refused']);
  });

  it('validates cwd and prompt shape with invalidParams', async () => {
    const harness = makeHarness({});
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();

    const relative = await rpcError(newSession(loopback, 'relative/path'));
    expect(relative.message).toMatch(/绝对路径/);
    expect(relative.code).toBe(-32602);

    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const nonText = await rpcError(
      loopback.clientConn.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]
      })
    );
    expect(nonText.message).toMatch(/不支持的提示块/);
    expect(nonText.code).toBe(-32602);
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns).toHaveLength(0);
  });

  it('cancels a live turn for real and keeps completed turns unaffected by late cancels', async () => {
    const harness = makeHarness({ model: delayedModel(400, 'cancel-test-reply') });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };

    const inFlight = prompt(loopback, sessionId, 'slow-question');
    await new Promise((resolve) => setTimeout(resolve, 120));
    await loopback.clientConn.agent.notify(methods.agent.session.cancel, { sessionId });
    const canceled = (await inFlight) as { stopReason: string };
    expect(canceled.stopReason).toBe('cancelled');
    await until(async () => {
      const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
      return turns[0]?.state === 'cancelled';
    });
    const canceledTurn = (await harness.protocolStore.listTurns(`a:${sessionId}`))[0]!;
    const run = await harness.runStore.getRun(canceledTurn.runId!);
    expect(run?.status).toBe('canceled');

    // A cancel AFTER terminal completion is a no-op (spec).
    const done = (await prompt(loopback, sessionId, 'quick-question')) as { stopReason: string };
    expect(done.stopReason).toBe('end_turn');
    await loopback.clientConn.agent.notify(methods.agent.session.cancel, { sessionId });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const settled = (await harness.protocolStore.listTurns(`a:${sessionId}`))[1]!;
    expect(settled.state).toBe('succeeded');

    // session/close returns {} and closes the session for real.
    const closed = await loopback.clientConn.agent.request(methods.agent.session.close, {
      sessionId
    });
    expect(closed).toEqual({});
    const afterClose = await rpcError(prompt(loopback, sessionId, 'post-close'));
    expect(afterClose.code).toBe(-32002);
  });

  it('adopts sessions across connections: load replays store facts, resume does not', async () => {
    const capture = capturingModel((_prompt, index) => (index === 0 ? 'R1' : 'R2'));
    const harness = makeHarness({ model: capture.model });
    closers.push(() => harness.role.close());

    const firstConnection = await openLoopback(harness, 'alice');
    await firstConnection.initialize();
    const { sessionId } = (await newSession(firstConnection)) as { sessionId: string };
    await prompt(firstConnection, sessionId, 'q1');

    // A second SAME-principal connection cannot prompt before adoption…
    const second = await openLoopback(harness, 'alice');
    await second.initialize();
    const notAdopted = await rpcError(prompt(second, sessionId, 'early'));
    expect(notAdopted.code).toBe(-32002);

    // …session/load adopts AND replays the persisted transcript exactly once.
    const loaded = await second.clientConn.agent.request(methods.agent.session.load, {
      sessionId,
      cwd: CWD,
      mcpServers: []
    });
    expect(loaded).toEqual({});
    await until(() => agentTextOf(second.updates).includes('R1'));
    const replayUser = second.updates.some(
      (notification) =>
        notification.update.sessionUpdate === 'user_message_chunk' &&
        notification.update.content.type === 'text' &&
        notification.update.content.text === 'q1'
    );
    expect(replayUser).toBe(true);

    // resume adopts without replaying anything new.
    const updatesBeforeResume = second.updates.length;
    const resumed = await second.clientConn.agent.request(methods.agent.session.resume, {
      sessionId,
      cwd: CWD
    });
    expect(resumed).toEqual({});
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(second.updates.length).toBe(updatesBeforeResume);
  });

  it('rejects session/close from a stale connection after another connection adopts the session', async () => {
    let modelEntered!: () => void;
    const modelStarted = new Promise<void>((resolve) => {
      modelEntered = resolve;
    });
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const gatedModel: ModelClient = {
      id: 'gated-adoption-close-model',
      async generate() {
        modelEntered();
        await modelGate;
        return { content: 'adopted-owner-reply', toolCalls: [] };
      }
    };
    const harness = makeHarness({ model: gatedModel });
    closers.push(() => harness.role.close());

    const first = await openLoopback(harness, 'alice');
    await first.initialize();
    const { sessionId } = (await newSession(first)) as { sessionId: string };

    const second = await openLoopback(harness, 'alice');
    await second.initialize();
    await second.clientConn.agent.request(methods.agent.session.resume, {
      sessionId,
      cwd: CWD
    });

    // Start an in-flight turn on the new owning connection.
    const livePrompt = prompt(second, sessionId, 'keep-running');
    await modelStarted;
    try {
      // Stale first connection must NOT be able to close the adopted session or cancel its run.
      const staleClose = await rpcError(
        first.clientConn.agent.request(methods.agent.session.close, { sessionId })
      );
      expect(staleClose.code).toBe(-32002);

      const storedAfterStaleClose = await harness.protocolStore.getSession(`a:${sessionId}`);
      expect(storedAfterStaleClose?.state).toBe('active');
    } finally {
      releaseModel();
    }
    const outcome = (await livePrompt) as { stopReason: string };
    expect(outcome.stopReason).toBe('end_turn');

    // Current owner can still close the session cleanly.
    const ownerClose = await second.clientConn.agent.request(methods.agent.session.close, {
      sessionId
    });
    expect(ownerClose).toEqual({});
    const storedAfterOwnerClose = await harness.protocolStore.getSession(`a:${sessionId}`);
    expect(storedAfterOwnerClose?.state).toBe('closed');
  });

  it('rejects session/close when another connection adopts the session during authorization', async () => {
    let closeAuthEntered!: () => void;
    const closeAuthStarted = new Promise<void>((resolve) => {
      closeAuthEntered = resolve;
    });
    let releaseCloseAuth!: () => void;
    const closeAuthGate = new Promise<void>((resolve) => {
      releaseCloseAuth = resolve;
    });
    let modelEntered!: () => void;
    const modelStarted = new Promise<void>((resolve) => {
      modelEntered = resolve;
    });
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const gatedModel: ModelClient = {
      id: 'gated-race-close-model',
      async generate() {
        modelEntered();
        await modelGate;
        return { content: 'raced-owner-reply', toolCalls: [] };
      }
    };
    const harness = makeHarness({
      model: gatedModel,
      policy: {
        async onAuthorize(operation) {
          if (operation.kind === 'session-close') {
            closeAuthEntered();
            await closeAuthGate;
          }
        }
      }
    });
    closers.push(() => harness.role.close());

    const first = await openLoopback(harness, 'alice');
    await first.initialize();
    const { sessionId } = (await newSession(first)) as { sessionId: string };

    const second = await openLoopback(harness, 'alice');
    await second.initialize();

    // First starts session/close and pauses inside authorize().
    const racingClose = first.clientConn.agent.request(methods.agent.session.close, { sessionId });
    await closeAuthStarted;

    let livePrompt: Promise<unknown>;
    try {
      // While first's authorize() is in flight, second adopts the session and starts a live turn.
      await second.clientConn.agent.request(methods.agent.session.resume, {
        sessionId,
        cwd: CWD
      });
      livePrompt = prompt(second, sessionId, 'do-not-cancel-me');
      await modelStarted;
    } finally {
      releaseCloseAuth();
    }

    try {
      // Now let first's authorize() resolve: atomic store close must reject with resourceNotFound
      // without closing second's session or cancelling second's active run.
      const closeErr = await rpcError(racingClose);
      expect(closeErr.code).toBe(-32002);

      const stored = await harness.protocolStore.getSession(`a:${sessionId}`);
      expect(stored?.state).toBe('active');
    } finally {
      releaseModel();
    }
    const outcome = (await livePrompt) as { stopReason: string };
    expect(outcome.stopReason).toBe('end_turn');
  });

  it('carries prior turns as run-history references: roles, tool calls and results survive verbatim', async () => {
    // Every turn uses a REAL test.echo tool call; turns 2-3 must receive the
    // prior runs' own transcripts through the E01 history authority — the
    // assistant tool call, the tool result and their pairing intact, no
    // "User:/Assistant:" flattening, and no recursive duplication. E01 driver
    // contract: each round's ledger transcript is [user, assistant(toolCalls),
    // tool]; the round's final reply lands in run.output, not the transcript.
    const model = toolCallingModel((user) => `done:${user}`);
    const harness = makeHarness({ model: model.model });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };

    const first = (await prompt(loopback, sessionId, 'q-tool-1')) as { stopReason: string };
    expect(first.stopReason).toBe('end_turn');
    // Turn 1's concluding model call: the run's OWN ledger transcript so far.
    const concludeTurn1 = model.transcripts[1]!;
    expect(concludeTurn1.map((entry) => entry.role)).toEqual(['user', 'assistant', 'tool']);
    expect(concludeTurn1[1]!.toolCalls?.[0]).toMatchObject({
      id: 'call-echo-1',
      name: 'test.echo'
    });
    expect(concludeTurn1[2]!.toolCallId).toBe('call-echo-1');
    expect(concludeTurn1[2]!.toolName).toBe('test.echo');
    expect(concludeTurn1[2]!.content).toBe('tool-input');

    const second = (await prompt(loopback, sessionId, 'q-tool-2')) as { stopReason: string };
    expect(second.stopReason).toBe('end_turn');
    const turnTwoView = model.transcripts[2]!;
    // Run 1's OWN transcript (verbatim, references not expanded) + the run's
    // DERIVED final-reply assistant entry + current user (E01 history
    // contract, 2026-09-19 rebuild: run.output is appended as a derived
    // assistant entry for later turns; the ledger row keeps [user,
    // assistant(toolCalls), tool]).
    expect(turnTwoView.map((entry) => entry.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user'
    ]);
    expect(turnTwoView[0]!.content).toBe('q-tool-1');
    expect(turnTwoView[3]).toMatchObject({ role: 'assistant', content: 'done:q-tool-1' });
    expect(turnTwoView[4]!.content).toBe('q-tool-2');
    expect(turnTwoView[1]!.toolCalls?.[0]?.id).toBe(turnTwoView[2]!.toolCallId);
    expect(turnTwoView.every((entry) => !entry.content.startsWith('User:'))).toBe(true);

    const third = (await prompt(loopback, sessionId, 'q-tool-3')) as { stopReason: string };
    expect(third.stopReason).toBe('end_turn');
    const turnThreeView = model.transcripts[4]!;
    expect(turnThreeView).toHaveLength(9); // run 1 (3+derived) + run 2 (3+derived) + current user
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    const [runOneId, runTwoId] = [turns[0]!.runId!, turns[1]!.runId!];
    const userTexts = turnThreeView
      .filter((entry) => entry.role === 'user')
      .map((entry) => entry.content);
    // NOT recursive: each prior round appears exactly once (round 1 is not
    // re-flattened inside round 2's history).
    expect(userTexts).toEqual(['q-tool-1', 'q-tool-2', 'q-tool-3']);
    // The COLLIDING tool-call id (both prior runs used call-echo-1) is
    // prefixed with the owning run id ONLY in this derived view, pairing
    // preserved on both sides; the ledger rows keep the model's original ids.
    expect(turnThreeView[1]!.toolCalls?.[0]?.id).toBe(`${runOneId}::call-echo-1`);
    expect(turnThreeView[2]!.toolCallId).toBe(`${runOneId}::call-echo-1`);
    expect(turnThreeView[3]).toMatchObject({ role: 'assistant', content: 'done:q-tool-1' });
    expect(turnThreeView[5]!.toolCalls?.[0]?.id).toBe(`${runTwoId}::call-echo-1`);
    expect(turnThreeView[6]!.toolCallId).toBe(`${runTwoId}::call-echo-1`);
    expect(turnThreeView[7]).toMatchObject({ role: 'assistant', content: 'done:q-tool-2' });
    const ledgerOne = await harness.runStore.getRun(runOneId);
    // driverState is an opaque persist bag; the ledger's OWN transcript row
    // (not the derived view) must still carry the model's original call id.
    const ledgerTranscript = (
      ledgerOne?.driverState as
        { transcript?: Array<{ toolCalls?: Array<{ id?: string }> }> } | undefined
    )?.transcript;
    expect(ledgerTranscript?.[1]?.toolCalls?.[0]?.id).toBe('call-echo-1');
    const toolEntries = turnThreeView.filter((entry) => entry.role === 'tool');
    expect(toolEntries).toHaveLength(2);
    for (const entry of toolEntries) {
      const paired = turnThreeView.some(
        (candidate) =>
          candidate.role === 'assistant' &&
          candidate.toolCalls?.some((call) => call.id === entry.toolCallId)
      );
      expect(paired).toBe(true);
    }
  });

  it('refuses the next turn when a prior run is unsettled in the ledger (divergent replica)', async () => {
    // E01 invariant: terminal runs are immutable (rewind refuses them), so a
    // SETTLED prior can never drift under a serial session. The reachable
    // ledger anomaly is a DIVERGENT REPLICA fact: a turn marked succeeded
    // while its bound run is still executing — unfinished work is not
    // history, and the next turn must be refused, never continued on it.
    const model = toolCallingModel(() => 'never-reached');
    const harness = makeHarness({ model: model.model });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    await prompt(loopback, sessionId, 'q-before-anomaly');

    // Seed the anomaly OUT OF BAND: a slow run (delayed model, same principal
    // and scope) plus a protocol turn bound to it and already marked
    // succeeded — exactly what a divergent follower would write.
    const delayed = new AgentRunService({
      store: harness.runStore,
      targets: [
        new LocalTrustedTarget(delayedModel(4_000, 'slow-reply'), builtinTestCapabilities())
      ],
      authority: 'acp-protocol-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w-slow',
      history: createRunHistoryReader(harness.runStore)
    });
    const slow = await delayed.submit(
      { idempotencyKey: 'manual:slow-anomaly', prompt: 'slow-q', tools: ['test.echo'] },
      { principal: executionPrincipalFromTransport(ALICE) }
    );
    expect(slow.outcome).toBe('created');
    const seeded = await harness.protocolStore.claimTurn({
      sessionKey: `a:${sessionId}`,
      scope: {
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        ownerSubjectKind: 'user',
        ownerSubjectId: 'user-alice'
      },
      connectionId: 'seed-anomaly-connection',
      role: 'agent',
      idempotencyKey: agentTurnSubmitKey(`a:${sessionId}`, 2),
      promptDigest: 'seed-anomaly',
      promptText: 'anomaly-q',
      now: new Date()
    });
    expect(seeded.outcome).toBe('claimed');
    if (seeded.outcome !== 'claimed') throw new Error('expected the anomaly turn to be claimed');
    await harness.protocolStore.updateTurn({
      turnId: seeded.record.turnId,
      runId: slow.outcome === 'created' ? slow.run.id : '',
      state: 'succeeded',
      outputText: 'fabricated-by-replica',
      now: new Date()
    });

    const refused = await rpcError(prompt(loopback, sessionId, 'q-after-anomaly'));
    expect(refused.code).toBe(ACP_ERROR.SUBMISSION_REFUSED);
    expect((refused.data as { reason?: string } | undefined)?.reason).toBe('history_drift');
    const after = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(after[2]?.state).toBe('refused');
    expect(after[2]?.failureDetail).toMatch(/has not settled/);
    // The slow run is untouched by the refusal: it keeps executing in the
    // shared ledger and settles on its own.
    const slowRun = await harness.runStore.getRun(slow.outcome === 'created' ? slow.run.id : '');
    expect(slowRun?.status).toBe('running');
  });

  it('serves single-turn sessions without a history authority but refuses honest multi-turn and load', async () => {
    const harness = makeHarness({ history: false });
    closers.push(() => harness.role.close());
    const loopback = await openLoopback(harness, 'alice');
    const initialized = (await loopback.initialize()) as {
      agentCapabilities: { loadSession?: boolean };
    };
    // The capability is honestly NOT advertised without the history authority.
    expect(initialized.agentCapabilities.loadSession).toBe(false);

    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const first = (await prompt(loopback, sessionId, 'single-turn-ok')) as {
      stopReason: string;
    };
    expect(first.stopReason).toBe('end_turn');

    // A second turn WOULD need prior-run history: refused (fail closed),
    // never a silent empty-history continuation.
    const refused = await rpcError(prompt(loopback, sessionId, 'needs-history'));
    expect(refused.code).toBe(ACP_ERROR.SUBMISSION_REFUSED);
    expect(refused.message).toMatch(/history_unavailable/);
    const turns = await harness.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns.map((turn) => turn.state)).toEqual(['succeeded', 'refused']);

    const load = await rpcError(
      loopback.clientConn.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: CWD,
        mcpServers: []
      })
    );
    expect(load.message).toMatch(/运行历史授权方/);
  });

  it('projects session/load from the ledger: user, assistant, tool call and result verbatim', async () => {
    const model = toolCallingModel(() => 'ledger-final');
    const harness = makeHarness({ model: model.model });
    closers.push(() => harness.role.close());

    const firstConnection = await openLoopback(harness, 'alice');
    await firstConnection.initialize();
    const { sessionId } = (await newSession(firstConnection)) as { sessionId: string };
    await prompt(firstConnection, sessionId, 'q-projection');

    // load on a fresh SAME-principal connection replays the LEDGER
    // projection (roles + tool pairing), not protocol text caches.
    const second = await openLoopback(harness, 'alice');
    await second.initialize();
    const loaded = await second.clientConn.agent.request(methods.agent.session.load, {
      sessionId,
      cwd: CWD,
      mcpServers: []
    });
    expect(loaded).toEqual({});
    await until(() =>
      second.updates.some(
        (notification) => notification.update.sessionUpdate === 'tool_call_update'
      )
    );
    const toolCall = second.updates.find(
      (notification) => notification.update.sessionUpdate === 'tool_call'
    );
    expect(toolCall?.update).toMatchObject({
      toolCallId: 'call-echo-1',
      title: 'test.echo',
      status: 'completed'
    });
    const toolResult = second.updates.find(
      (notification) => notification.update.sessionUpdate === 'tool_call_update'
    );
    expect(toolResult?.update).toMatchObject({ toolCallId: 'call-echo-1' });
    const replayUser = second.updates.some(
      (notification) =>
        notification.update.sessionUpdate === 'user_message_chunk' &&
        notification.update.content.type === 'text' &&
        notification.update.content.text === 'q-projection'
    );
    expect(replayUser).toBe(true);
    const replayFinal = second.updates.some(
      (notification) =>
        notification.update.sessionUpdate === 'agent_message_chunk' &&
        notification.update.content.type === 'text' &&
        notification.update.content.text === 'ledger-final'
    );
    expect(replayFinal).toBe(true);
  });
});
