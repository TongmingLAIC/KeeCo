import { afterEach, describe, expect, it } from 'vitest';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { ClientConnection, SessionNotification } from '@agentclientprotocol/sdk';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities,
  createRunHistoryReader,
  type ModelClient
} from '@keeco/agent-runtime';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  ACP_ERROR,
  AcpAgentRole,
  AcpClientRole,
  InMemoryAcpProtocolStore,
  SqlAcpProtocolStore,
  agentTurnDigest,
  agentTurnSubmitKey,
  executionPrincipalFromTransport,
  type AcpAuthorizationPort,
  type AcpProtocolStore,
  type AcpScope,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

/**
 * P25c restart recovery (items 3-4): a NEW role generation over the SAME
 * stores recovers crash-window and interrupted turns from PERSISTED facts
 * only. The run ledger is the authority: a crash-window turn (claimed, never
 * submitted) is re-submitted under its derived idempotency key — never a
 * second run for the same turn; a turn bound to a live run is followed, not
 * re-executed; a vanished run is refused honestly; client-role turns are
 * NEVER re-sent (unknown outcome persisted).
 */

const ALICE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};

const SCOPE: AcpScope = {
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  ownerSubjectKind: 'user',
  ownerSubjectId: 'user-alice'
};

const CWD = '/tmp/keeco-acp-test';

const AUTHORIZATION: AcpAuthorizationPort = {
  async authenticate({ metadata }) {
    return metadata['token'] === 'alice' ? ALICE : null;
  },
  async authorize() {
    return { allowed: true };
  },
  executionPrincipalOf: executionPrincipalFromTransport
};

/** Deterministic test model capturing the CURRENT-turn prompt of every call. */
function capturingModel(replyOf: (prompt: string, index: number) => string): {
  model: ModelClient;
  prompts: string[];
} {
  const prompts: string[] = [];
  return {
    prompts,
    model: {
      id: 'capturing-test-model',
      async generate(request) {
        // The LAST user entry is THIS run's own prompt; earlier ones are
        // run-history context — capture only the current turn's.
        const users = request.transcript.filter((entry) => entry.role === 'user');
        const user = users[users.length - 1]?.content ?? '';
        prompts.push(user);
        return { content: replyOf(user, prompts.length - 1), toolCalls: [] };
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

/**
 * Restart-harness: `generation()` builds a FRESH AgentRunService + AcpAgentRole
 * over the SAME run/protocol stores — exactly what a process restart sees
 * (memory stores here; the PG candidate schema carries the same facts).
 */
function makeWorld(options: { model: ModelClient; protocolStore?: AcpProtocolStore }) {
  const runStore = new InMemoryRunStore();
  const protocolStore = options.protocolStore ?? new InMemoryAcpProtocolStore();
  const history = createRunHistoryReader(runStore);
  const generation = (n: number) => {
    const runService = new AgentRunService({
      store: runStore,
      targets: [new LocalTrustedTarget(options.model, builtinTestCapabilities())],
      authority: `acp-recovery-test-gen${n}`,
      scope: SCOPE,
      workerId: `w-gen${n}`,
      leaseTtlMs: 60_000,
      history
    });
    const role = new AcpAgentRole({
      authorization: AUTHORIZATION,
      runService,
      runStore,
      protocolStore,
      history,
      config: {
        agentInfo: { name: 'keeco-acp-test', version: '0.0.0' },
        profile: { agentKey: 'acp-test', tools: ['test.echo'], agent: null },
        pollIntervalMs: 10,
        kickExecution: () => void runService.drain(50)
      }
    });
    return { runService, role };
  };
  return { runStore, protocolStore, generation };
}

interface Loopback {
  readonly clientConn: ClientConnection;
  readonly updates: SessionNotification[];
  initialize(): Promise<unknown>;
}

const openLoopback = async (role: AcpAgentRole): Promise<Loopback> => {
  const agentConnection = await role.openConnection({
    transport: 'stdio:loopback',
    metadata: { token: 'alice' }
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

/**
 * Seeds a crash-window turn DIRECTLY in the store: claimed (seq minted, busy
 * held) but never submitted (runId null) — the exact state between the atomic
 * claim and the run submit when the process dies.
 */
async function seedCrashWindowTurn(input: {
  protocolStore: AcpProtocolStore;
  connectionId: string;
  sessionKey: string;
  promptText: string;
  tools: readonly string[];
  now?: Date;
}) {
  return input.protocolStore.claimTurn({
    sessionKey: input.sessionKey,
    scope: SCOPE,
    connectionId: input.connectionId,
    role: 'agent',
    idempotencyKey: `seed:${input.sessionKey}:${Date.now()}:${Math.random()}`,
    promptDigest: agentTurnDigest({
      agentKey: 'acp-test',
      promptText: input.promptText,
      tools: input.tools
    }),
    promptText: input.promptText,
    now: input.now ?? new Date()
  });
}

async function until(assertion: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await assertion()) return;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('ACP restart recovery (P25c items 3-4)', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  it('resubmits a crash-window turn exactly once and continues the session after restart', async () => {
    const capture = capturingModel((_prompt, index) => (index === 0 ? 'crash-r1' : 'crash-r2'));
    const world = makeWorld({ model: capture.model });
    const gen1 = world.generation(1);

    // Generation 1 completes turn 1 for real (a REAL run in the ledger).
    const gen1Loopback = await openLoopback(gen1.role);
    await gen1Loopback.initialize();
    const session1 = (await gen1Loopback.clientConn.agent.request(methods.agent.session.new, {
      cwd: CWD,
      mcpServers: []
    })) as { sessionId: string };
    const sessionKey = `a:${session1.sessionId}`;
    const first = (await gen1Loopback.clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: session1.sessionId,
      prompt: [{ type: 'text', text: 'crash-q1' }]
    })) as { stopReason: string };
    expect(first.stopReason).toBe('end_turn');

    // Crash window: turn 2 claimed in the store, the process dies before the
    // run submit. Generation 1 closes (admission) without settling it.
    const seeded = await seedCrashWindowTurn({
      protocolStore: world.protocolStore,
      connectionId: 'seed-crash-connection',
      sessionKey,
      promptText: 'crash-q2',
      tools: ['test.echo']
    });
    expect(seeded.outcome).toBe('claimed');
    await gen1.role.close();

    // Generation 2 over the SAME stores recovers from persisted facts only.
    const gen2 = world.generation(2);
    closers.push(() => gen2.role.close());
    const recovered = await gen2.role.recover();
    expect(recovered.resubmitted).toBe(1);
    await until(async () => {
      const turns = await world.protocolStore.listTurns(sessionKey);
      return turns[1]?.state === 'succeeded';
    });
    const turns = await world.protocolStore.listTurns(sessionKey);
    expect(turns.map((turn) => turn.turnSeq)).toEqual([1, 2]);
    expect(turns[1]!.runId).toBeTruthy();
    // H2: the resubmitted run carries ONLY the current prompt; turn 1 arrives
    // as a run-history REFERENCE (persisted association facts, not memory and
    // not a flattened text copy).
    expect(capture.prompts[1]).toBe('crash-q2');
    const recoveredRun = await world.runStore.getRun(turns[1]!.runId!);
    expect(recoveredRun?.input.history?.references).toHaveLength(1);
    expect(recoveredRun?.input.history?.references[0]).toMatchObject({
      runId: turns[0]!.runId
    });
    expect(turns[1]!.historyDigest).toBeTruthy();
    // Exactly one run per turn — the derived key deduped across generations.
    const runs = await world.runStore.listRuns(SCOPE, { limit: 10 });
    expect(runs).toHaveLength(2);

    // Recovery is idempotent: nothing open remains, a second pass is a no-op.
    const again = await gen2.role.recover();
    expect(again).toEqual({ resubmitted: 0, settled: 0, refused: 0 });

    // The session continues after restart: same principal adopts via load and
    // takes turn 3 on the new generation.
    const gen2Loopback = await openLoopback(gen2.role);
    await gen2Loopback.initialize();
    const loaded = await gen2Loopback.clientConn.agent.request(methods.agent.session.load, {
      sessionId: session1.sessionId,
      cwd: CWD,
      mcpServers: []
    });
    expect(loaded).toEqual({});
    const third = (await gen2Loopback.clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: session1.sessionId,
      prompt: [{ type: 'text', text: 'crash-q3' }]
    })) as { stopReason: string };
    expect(third.stopReason).toBe('end_turn');
    const finalTurns = await world.protocolStore.listTurns(sessionKey);
    expect(finalTurns.map((turn) => turn.turnSeq)).toEqual([1, 2, 3]);
    const finalRuns = await world.runStore.listRuns(SCOPE, { limit: 10 });
    expect(finalRuns).toHaveLength(3);
  });

  it('never re-executes a turn bound to a live run: repeated recover submits nothing', async () => {
    const world = makeWorld({ model: delayedModel(600, 'interrupted-reply') });
    const gen1 = world.generation(1);

    const gen1Loopback = await openLoopback(gen1.role);
    await gen1Loopback.initialize();
    const session1 = (await gen1Loopback.clientConn.agent.request(methods.agent.session.new, {
      cwd: CWD,
      mcpServers: []
    })) as { sessionId: string };
    const sessionKey = `a:${session1.sessionId}`;
    const inFlight = gen1Loopback.clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: session1.sessionId,
      prompt: [{ type: 'text', text: 'interrupted-q' }]
    });
    // Attach before close so the mid-close unknown-outcome response is a
    // handled observation, never an unhandled rejection.
    const outcomePromise = inFlight.then(
      () => 'unexpected-success' as const,
      (error: Error & { code?: number }) =>
        error.code === ACP_ERROR.UNKNOWN_OUTCOME
          ? ('unknown-outcome' as const)
          : ('failed' as const)
    );
    await until(async () => {
      const turns = await world.protocolStore.listTurns(sessionKey);
      return turns[0]?.runId !== null && turns[0] !== undefined;
    });

    // Restart mid-run: the run KEEPS executing in the shared ledger (dispose
    // never cancels persisted runs); the in-flight prompt settles as unknown.
    await gen1.role.close();
    const outcome = await outcomePromise;
    expect(outcome).not.toBe('unexpected-success');

    const gen2 = world.generation(2);
    closers.push(() => gen2.role.close());
    const first = await gen2.role.recover();
    expect(first).toEqual({ resubmitted: 0, settled: 0, refused: 0 });
    // Second recover while the SAME run is still active: it must follow the
    // existing association, never submit another run for the turn.
    const second = await gen2.role.recover();
    expect(second).toEqual({ resubmitted: 0, settled: 0, refused: 0 });
    const runsMidRecovery = await world.runStore.listRuns(SCOPE, { limit: 10 });
    expect(runsMidRecovery).toHaveLength(1);

    // The background follower settles the turn from the ledger's terminal run.
    await until(async () => {
      const turns = await world.protocolStore.listTurns(sessionKey);
      return turns[0]?.state === 'succeeded';
    });
    const settled = (await world.protocolStore.listTurns(sessionKey))[0]!;
    expect(settled.outputText).toBe('interrupted-reply');
    const runsAfter = await world.runStore.listRuns(SCOPE, { limit: 10 });
    expect(runsAfter).toHaveLength(1);
  });

  it('settles an old-generation turn from the completed run in the ledger, without replay', async () => {
    const capture = capturingModel(() => 'external-completion');
    const world = makeWorld({ model: capture.model });
    const gen1 = world.generation(1);

    // Turn 1 real; turn 2 is claimed, bound to a run that ALREADY completed
    // in the ledger before the restart (old generation's events only).
    const gen1Loopback = await openLoopback(gen1.role);
    await gen1Loopback.initialize();
    const session1 = (await gen1Loopback.clientConn.agent.request(methods.agent.session.new, {
      cwd: CWD,
      mcpServers: []
    })) as { sessionId: string };
    const sessionKey = `a:${session1.sessionId}`;
    await gen1Loopback.clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: session1.sessionId,
      prompt: [{ type: 'text', text: 'old-gen-q1' }]
    });

    const seeded = await seedCrashWindowTurn({
      protocolStore: world.protocolStore,
      connectionId: 'seed-oldgen-connection',
      sessionKey,
      promptText: 'old-gen-q2',
      tools: ['test.echo']
    });
    expect(seeded.outcome).toBe('claimed');
    const completed = await gen1.runService.submit(
      {
        idempotencyKey: `manual:${sessionKey}:2`,
        prompt: 'old-gen-q2',
        tools: ['test.echo']
      },
      { principal: executionPrincipalFromTransport(ALICE), agent: null }
    );
    expect(completed.outcome).toBe('created');
    if (completed.outcome !== 'created') throw new Error('expected the run to be created');
    await gen1.runService.drain(50);
    await until(async () => {
      const run = await world.runStore.getRun(completed.run.id);
      return run?.status === 'succeeded';
    });
    await world.protocolStore.updateTurn({
      turnId: seeded.outcome === 'claimed' ? seeded.record.turnId : '',
      runId: completed.run.id,
      now: new Date()
    });
    await gen1.role.close();

    // Generation 2 has NO connection to emit on: the turn settles purely from
    // the ledger's terminal run — no event replay, no re-execution.
    const gen2 = world.generation(2);
    closers.push(() => gen2.role.close());
    const recovered = await gen2.role.recover();
    expect(recovered.settled).toBe(1);
    const turns = await world.protocolStore.listTurns(sessionKey);
    expect(turns[1]!.state).toBe('succeeded');
    expect(turns[1]!.outputText).toBe('external-completion');
    // The model ran exactly as often as the ledger says — no recovery replay.
    expect(capture.prompts).toHaveLength(2);
  });

  it('refuses a recovery whose derived submit key conflicts, and a vanished bound run', async () => {
    const capture = capturingModel(() => 'conflict-reply');
    const world = makeWorld({ model: capture.model });
    const gen1 = world.generation(1);

    const gen1Loopback = await openLoopback(gen1.role);
    await gen1Loopback.initialize();
    const session1 = (await gen1Loopback.clientConn.agent.request(methods.agent.session.new, {
      cwd: CWD,
      mcpServers: []
    })) as { sessionId: string };
    const sessionKey = `a:${session1.sessionId}`;
    await gen1Loopback.clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: session1.sessionId,
      prompt: [{ type: 'text', text: 'conflict-q1' }]
    });

    // Crash-window turn whose derived key was ALREADY used by a different
    // prompt (a divergent replica): the ledger conflict must surface as a
    // refusal, never a second run.
    const conflicting = await seedCrashWindowTurn({
      protocolStore: world.protocolStore,
      connectionId: 'seed-conflict-connection',
      sessionKey,
      promptText: 'conflict-q2',
      tools: ['test.echo']
    });
    expect(conflicting.outcome).toBe('claimed');
    await gen1.runService.submit(
      {
        idempotencyKey: agentTurnSubmitKey(sessionKey, 2),
        prompt: 'divergent-replica-content',
        tools: ['test.echo']
      },
      { principal: executionPrincipalFromTransport(ALICE), agent: null }
    );

    // A second session's turn is bound to a run id that does NOT exist in the
    // ledger (store split): honest refusal, never fabricated success.
    const session2 = (await gen1Loopback.clientConn.agent.request(methods.agent.session.new, {
      cwd: CWD,
      mcpServers: []
    })) as { sessionId: string };
    const vanished = await seedCrashWindowTurn({
      protocolStore: world.protocolStore,
      connectionId: 'seed-vanished-connection',
      sessionKey: `a:${session2.sessionId}`,
      promptText: 'vanished-q',
      tools: ['test.echo']
    });
    expect(vanished.outcome).toBe('claimed');
    if (vanished.outcome !== 'claimed') throw new Error('expected the vanished turn to be claimed');
    await world.protocolStore.updateTurn({
      turnId: vanished.record.turnId,
      runId: 'run-missing-from-ledger',
      now: new Date()
    });
    await gen1.role.close();

    const gen2 = world.generation(2);
    closers.push(() => gen2.role.close());
    const recovered = await gen2.role.recover();
    expect(recovered.refused).toBe(2);
    expect(recovered.resubmitted).toBe(0);

    const conflictTurn = (await world.protocolStore.listTurns(sessionKey))[1]!;
    expect(conflictTurn.state).toBe('refused');
    expect(conflictTurn.failureDetail).toMatch(/摘要/);
    const vanishedTurn = (await world.protocolStore.listTurns(`a:${session2.sessionId}`))[0]!;
    expect(vanishedTurn.state).toBe('refused');
    expect(vanishedTurn.failureDetail).toMatch(/账本中缺失/);
    const runs = await world.runStore.listRuns(SCOPE, { limit: 10 });
    expect(runs).toHaveLength(2); // turn 1 + the divergent pre-submitted run
  });

  it('marks client-role open turns unknown after restart and never re-sends them', async () => {
    const world = makeWorld({ model: capturingModel(() => 'unused').model });
    // Seed a client-role fact chain directly in the shared store: the child
    // died with the host process, so the remote outcome is unknowable.
    const connection = await world.protocolStore.openConnection({
      role: 'client',
      scope: SCOPE,
      peerId: 'external-fixture',
      transport: 'stdio:first-party-trusted',
      now: new Date()
    });
    const sessionKey = 'c:external-fixture:fixture-session-1';
    await world.protocolStore.createSession({
      sessionKey,
      role: 'client',
      sessionId: 'fixture-session-1',
      peerId: 'external-fixture',
      scope: SCOPE,
      connectionId: connection.connectionId,
      cwd: CWD,
      additionalDirectories: [],
      mcpServerNames: [],
      now: new Date()
    });
    const claimed = await world.protocolStore.claimTurn({
      sessionKey,
      scope: SCOPE,
      connectionId: connection.connectionId,
      role: 'client',
      idempotencyKey: 'business-key-1',
      promptDigest: agentTurnDigest({
        agentKey: 'acp-test',
        promptText: 'outbound-q',
        tools: ['test.echo']
      }),
      promptText: 'outbound-q',
      now: new Date()
    });
    expect(claimed.outcome).toBe('claimed');
    if (claimed.outcome !== 'claimed') throw new Error('expected the turn to be claimed');

    const clientRole = new AcpClientRole({
      authorization: AUTHORIZATION,
      registry: {
        get: async () => null,
        list: async () => []
      },
      protocolStore: world.protocolStore,
      config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
    });
    const result = await clientRole.recover();
    expect(result.markedUnknown).toBe(1);
    const turn = await world.protocolStore.getTurn(claimed.record.turnId);
    expect(turn?.state).toBe('unknown');
    expect(turn?.unknownReason).toBe('process-exit');
    // Idempotent: the second pass finds nothing open.
    const again = await clientRole.recover();
    expect(again.markedUnknown).toBe(0);
  });

  it('SQLite/SQL store: recovering a refused crash-window turn does not permanently wedge subsequent prompts with SESSION_BUSY', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-acp-sql-recovery-'));
    const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
    try {
      await db.query(
        `CREATE TABLE acp_connections (
           connection_id TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           tenant_id TEXT NOT NULL,
           workspace_id TEXT NOT NULL,
           owner_subject_kind TEXT NOT NULL,
           owner_subject_id TEXT NOT NULL,
           peer_id TEXT,
           transport TEXT NOT NULL,
           state TEXT NOT NULL,
           created_at TEXT NOT NULL,
           closed_at TEXT,
           peer_name TEXT,
           peer_version TEXT,
           peer_protocol_version INTEGER
         )`
      );
      await db.query(
        `CREATE TABLE acp_sessions (
           session_key TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           session_id TEXT NOT NULL,
           peer_id TEXT,
           tenant_id TEXT NOT NULL,
           workspace_id TEXT NOT NULL,
           owner_subject_kind TEXT NOT NULL,
           owner_subject_id TEXT NOT NULL,
           connection_id TEXT NOT NULL REFERENCES acp_connections (connection_id),
           cwd TEXT NOT NULL,
           additional_directories TEXT NOT NULL DEFAULT '[]',
           mcp_server_names TEXT NOT NULL DEFAULT '[]',
           state TEXT NOT NULL,
           turn_seq INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           closed_at TEXT
         )`
      );
      await db.query(
        `CREATE TABLE acp_turns (
           turn_id TEXT PRIMARY KEY,
           session_key TEXT NOT NULL REFERENCES acp_sessions (session_key),
           turn_seq INTEGER NOT NULL,
           role TEXT NOT NULL,
           connection_id TEXT NOT NULL REFERENCES acp_connections (connection_id),
           idempotency_key TEXT NOT NULL,
           prompt_digest TEXT NOT NULL,
           prompt_text TEXT NOT NULL,
           history_digest TEXT,
           run_id TEXT,
           state TEXT NOT NULL,
           stop_reason TEXT,
           send_attempts INTEGER NOT NULL DEFAULT 0,
           unknown_reason TEXT,
           output_text TEXT,
           failure_detail TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           CONSTRAINT acp_turns_seq UNIQUE (session_key, turn_seq),
           CONSTRAINT acp_turns_idempotency UNIQUE (session_key, idempotency_key)
         )`
      );
      await db.query(
        `CREATE UNIQUE INDEX acp_turns_one_open_per_session
           ON acp_turns (session_key)
           WHERE state IN ('pending', 'running')`
      );

      const sqlStore = new SqlAcpProtocolStore(sqliteEngine(db));
      const world = makeWorld({
        model: capturingModel((prompt) => `reply:${prompt}`).model,
        protocolStore: sqlStore
      });
      const gen1 = world.generation(1);
      const loopback1 = await openLoopback(gen1.role);
      await loopback1.initialize();
      const created = await loopback1.clientConn.agent.request(methods.agent.session.new, {
        cwd: CWD,
        mcpServers: []
      });
      const sessionKey = `a:${created.sessionId}`;
      const storedSession = (await sqlStore.getSession(sessionKey))!;

      // Simulate a turn claimed with the legacy empty-string placeholder that
      // crashed before updateTurn landed, while a divergent run already owns
      // turn 1's submit key so recovery settles turn 1 as 'refused'.
      const crashedClaim = await sqlStore.claimTurn({
        sessionKey,
        scope: SCOPE,
        connectionId: storedSession.connectionId,
        role: 'agent',
        idempotencyKey: '',
        promptDigest: agentTurnDigest({
          agentKey: 'acp-test',
          promptText: 'crashed-turn-1',
          tools: ['test.echo']
        }),
        promptText: 'crashed-turn-1',
        now: new Date()
      });
      expect(crashedClaim.outcome).toBe('claimed');

      await gen1.runService.submit(
        {
          idempotencyKey: agentTurnSubmitKey(sessionKey, 1),
          prompt: 'divergent-prompt',
          tools: ['test.echo']
        },
        { principal: executionPrincipalFromTransport(ALICE), agent: null }
      );
      await gen1.role.close();

      // Generation 2 recovers and refuses turn 1.
      const gen2 = world.generation(2);
      const recovered = await gen2.role.recover();
      expect(recovered.refused).toBe(1);

      const turnsAfterRecover = await sqlStore.listTurns(sessionKey);
      expect(turnsAfterRecover[0]?.state).toBe('refused');
      expect(turnsAfterRecover[0]?.idempotencyKey).toBe(agentTurnSubmitKey(sessionKey, 1));

      // Sending a follow-up prompt on the recovered session must succeed, NOT
      // fail with SESSION_BUSY due to colliding on (session_key, '').
      const loopback2 = await openLoopback(gen2.role);
      await loopback2.initialize();
      await loopback2.clientConn.agent.request(methods.agent.session.resume, {
        sessionId: created.sessionId,
        cwd: CWD,
        mcpServers: []
      });
      const promptRes = await loopback2.clientConn.agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'after-recovery-turn-2' }]
      });
      expect(promptRes.stopReason).toBe('end_turn');
      await gen2.role.close();
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('InMemoryAcpProtocolStore.claimTurn rejects closed sessions and duplicate idempotencyKey like SqlAcpProtocolStore', async () => {
    const store = new InMemoryAcpProtocolStore();
    const now = new Date('2026-01-01T00:00:00.000Z');
    const conn = await store.openConnection({
      role: 'agent',
      scope: SCOPE,
      peerId: null,
      transport: 'stdio:loopback',
      now
    });
    const sessionKey = 'a:parity-session';
    await store.createSession({
      sessionKey,
      role: 'agent',
      sessionId: 'parity-session',
      peerId: null,
      scope: SCOPE,
      connectionId: conn.connectionId,
      cwd: CWD,
      additionalDirectories: [],
      mcpServerNames: [],
      now
    });

    const first = await store.claimTurn({
      sessionKey,
      scope: SCOPE,
      connectionId: conn.connectionId,
      role: 'agent',
      idempotencyKey: 'dup-key-1',
      promptDigest: 'd1',
      promptText: 'hello',
      now
    });
    expect(first.outcome).toBe('claimed');
    if (first.outcome !== 'claimed') throw new Error('expected claimed');
    await store.updateTurn({ turnId: first.record.turnId, state: 'succeeded', now });

    // Reusing a terminal turn's idempotencyKey must conflict (parity with SQL UNIQUE constraint).
    const dup = await store.claimTurn({
      sessionKey,
      scope: SCOPE,
      connectionId: conn.connectionId,
      role: 'agent',
      idempotencyKey: 'dup-key-1',
      promptDigest: 'd2',
      promptText: 'again',
      now
    });
    expect(dup.outcome).toBe('busy');
    if (dup.outcome === 'busy') expect(dup.openTurn.turnId).toBe(first.record.turnId);

    // Closed sessions must reject new claims as missing (parity with SQL state='active' guard).
    await store.closeSession({ sessionKey, scope: SCOPE, now });
    const afterClose = await store.claimTurn({
      sessionKey,
      scope: SCOPE,
      connectionId: conn.connectionId,
      role: 'agent',
      idempotencyKey: 'fresh-key-2',
      promptDigest: 'd3',
      promptText: 'after close',
      now
    });
    expect(afterClose.outcome).toBe('missing');
  });

  async function withSqlAcpStore(fn: (sqlStore: SqlAcpProtocolStore) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'keeco-acp-sql-parity-'));
    const db = await SqliteDatabase.open(join(root, 'acp.sqlite'));
    try {
      await db.query(
        `CREATE TABLE acp_connections (
           connection_id TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           tenant_id TEXT NOT NULL,
           workspace_id TEXT NOT NULL,
           owner_subject_kind TEXT NOT NULL,
           owner_subject_id TEXT NOT NULL,
           peer_id TEXT,
           transport TEXT NOT NULL,
           state TEXT NOT NULL,
           created_at TEXT NOT NULL,
           closed_at TEXT,
           peer_name TEXT,
           peer_version TEXT,
           peer_protocol_version INTEGER
         )`
      );
      await db.query(
        `CREATE TABLE acp_sessions (
           session_key TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           session_id TEXT NOT NULL,
           peer_id TEXT,
           tenant_id TEXT NOT NULL,
           workspace_id TEXT NOT NULL,
           owner_subject_kind TEXT NOT NULL,
           owner_subject_id TEXT NOT NULL,
           connection_id TEXT NOT NULL REFERENCES acp_connections (connection_id),
           cwd TEXT NOT NULL,
           additional_directories TEXT NOT NULL DEFAULT '[]',
           mcp_server_names TEXT NOT NULL DEFAULT '[]',
           state TEXT NOT NULL,
           turn_seq INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           closed_at TEXT
         )`
      );
      await db.query(
        `CREATE TABLE acp_turns (
           turn_id TEXT PRIMARY KEY,
           session_key TEXT NOT NULL REFERENCES acp_sessions (session_key),
           turn_seq INTEGER NOT NULL,
           role TEXT NOT NULL,
           connection_id TEXT NOT NULL REFERENCES acp_connections (connection_id),
           idempotency_key TEXT NOT NULL,
           prompt_digest TEXT NOT NULL,
           prompt_text TEXT NOT NULL,
           history_digest TEXT,
           run_id TEXT,
           state TEXT NOT NULL,
           stop_reason TEXT,
           send_attempts INTEGER NOT NULL DEFAULT 0,
           unknown_reason TEXT,
           output_text TEXT,
           failure_detail TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           CONSTRAINT acp_turns_seq UNIQUE (session_key, turn_seq),
           CONSTRAINT acp_turns_idempotency UNIQUE (session_key, idempotency_key)
         )`
      );
      await db.query(
        `CREATE TABLE acp_permission_requests (
           request_id TEXT PRIMARY KEY,
           role TEXT NOT NULL,
           connection_id TEXT NOT NULL REFERENCES acp_connections (connection_id),
           peer_id TEXT NOT NULL,
           session_id TEXT NOT NULL,
           turn_id TEXT REFERENCES acp_turns (turn_id),
           tool_call_id TEXT NOT NULL,
           options TEXT NOT NULL,
           outcome TEXT NOT NULL,
           selected_option_id TEXT,
           late INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL,
           decided_at TEXT
         )`
      );
      await fn(new SqlAcpProtocolStore(sqliteEngine(db)));
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  it('SqlAcpProtocolStore.findSession returns null for client role when peerId is null or empty', async () => {
    await withSqlAcpStore(async (sqlStore) => {
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const conn = await sqlStore.openConnection({
        role: 'client',
        scope: SCOPE,
        peerId: 'null',
        transport: 'stdio:loopback',
        now: t0
      });
      await sqlStore.createSession({
        sessionKey: 'c:null:s-literal',
        role: 'client',
        sessionId: 's-literal',
        peerId: 'null',
        scope: SCOPE,
        connectionId: conn.connectionId,
        cwd: CWD,
        additionalDirectories: [],
        mcpServerNames: [],
        now: t0
      });
      const foundNullPeer = await sqlStore.findSession({
        role: 'client',
        scope: SCOPE,
        peerId: null,
        sessionId: 's-literal'
      });
      expect(foundNullPeer).toBeNull();
    });
  });

  it('SqlAcpProtocolStore.updateTurn bumps owning session updatedAt for listSessions recency', async () => {
    await withSqlAcpStore(async (sqlStore) => {
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const t1 = new Date('2026-01-01T00:01:00.000Z');
      const t2 = new Date('2026-01-01T00:02:00.000Z');
      const conn = await sqlStore.openConnection({
        role: 'client',
        scope: SCOPE,
        peerId: 'peer-a',
        transport: 'stdio:loopback',
        now: t0
      });
      await sqlStore.createSession({
        sessionKey: 'c:peer-a:s-older',
        role: 'client',
        sessionId: 's-older',
        peerId: 'peer-a',
        scope: SCOPE,
        connectionId: conn.connectionId,
        cwd: CWD,
        additionalDirectories: [],
        mcpServerNames: [],
        now: t0
      });
      await sqlStore.createSession({
        sessionKey: 'c:peer-a:s-newer',
        role: 'client',
        sessionId: 's-newer',
        peerId: 'peer-a',
        scope: SCOPE,
        connectionId: conn.connectionId,
        cwd: CWD,
        additionalDirectories: [],
        mcpServerNames: [],
        now: t1
      });
      const claim = await sqlStore.claimTurn({
        sessionKey: 'c:peer-a:s-older',
        scope: SCOPE,
        connectionId: conn.connectionId,
        role: 'client',
        idempotencyKey: 'turn-1',
        promptDigest: 'd1',
        promptText: 'hi',
        now: t0
      });
      expect(claim.outcome).toBe('claimed');
      if (claim.outcome !== 'claimed') throw new Error('expected claimed');
      await sqlStore.updateTurn({
        turnId: claim.record.turnId,
        state: 'succeeded',
        now: t2
      });
      const updatedSession = await sqlStore.getSession('c:peer-a:s-older');
      expect(updatedSession?.updatedAt.toISOString()).toBe(t2.toISOString());
      const listed = await sqlStore.listSessions({ scope: SCOPE, role: 'client', limit: 10 });
      expect(listed[0]?.sessionKey).toBe('c:peer-a:s-older');
    });
  });

  it('SqlAcpProtocolStore.settlePermissionRequest clears selectedOptionId when late is true', async () => {
    await withSqlAcpStore(async (sqlStore) => {
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const t1 = new Date('2026-01-01T00:01:00.000Z');
      const conn = await sqlStore.openConnection({
        role: 'client',
        scope: SCOPE,
        peerId: 'peer-a',
        transport: 'stdio:loopback',
        now: t0
      });
      const perm = await sqlStore.recordPermissionRequest({
        role: 'client',
        connectionId: conn.connectionId,
        peerId: 'peer-a',
        sessionId: 's-1',
        turnId: null,
        toolCallId: 'tool-1',
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        now: t0
      });
      const settled = await sqlStore.settlePermissionRequest({
        requestId: perm.requestId,
        outcome: 'selected',
        selectedOptionId: 'allow-once',
        late: true,
        now: t1
      });
      expect(settled.outcome).toBe('late');
      expect(settled.record?.late).toBe(true);
      expect(settled.record?.selectedOptionId).toBeNull();
    });
  });

  it('closeSession enforces optional connectionId ownership in both SqlAcpProtocolStore and InMemoryAcpProtocolStore', async () => {
    const check = async (store: AcpProtocolStore) => {
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const t1 = new Date('2026-01-01T00:01:00.000Z');
      const t2 = new Date('2026-01-01T00:02:00.000Z');
      const connA = await store.openConnection({
        role: 'agent',
        scope: SCOPE,
        peerId: null,
        transport: 'stdio:loopback',
        now: t0
      });
      const connB = await store.openConnection({
        role: 'agent',
        scope: SCOPE,
        peerId: null,
        transport: 'stdio:loopback',
        now: t0
      });
      const sessionKey = 'a:s-close-owner';
      await store.createSession({
        sessionKey,
        role: 'agent',
        sessionId: 's-close-owner',
        peerId: null,
        scope: SCOPE,
        connectionId: connA.connectionId,
        cwd: CWD,
        additionalDirectories: [],
        mcpServerNames: [],
        now: t0
      });
      await store.adoptSession({
        sessionKey,
        scope: SCOPE,
        connectionId: connB.connectionId,
        additionalDirectories: [],
        now: t1
      });
      const stale = await store.closeSession({
        sessionKey,
        scope: SCOPE,
        connectionId: connA.connectionId,
        now: t2
      });
      expect(stale).toEqual({ outcome: 'not-owner' });
      expect((await store.getSession(sessionKey))?.state).toBe('active');

      const owned = await store.closeSession({
        sessionKey,
        scope: SCOPE,
        connectionId: connB.connectionId,
        now: t2
      });
      expect(owned).toEqual({ outcome: 'closed' });
      expect((await store.getSession(sessionKey))?.state).toBe('closed');

      const staleAfterClose = await store.closeSession({
        sessionKey,
        scope: SCOPE,
        connectionId: connA.connectionId,
        now: t2
      });
      expect(staleAfterClose).toEqual({ outcome: 'not-owner' });
    };

    await check(new InMemoryAcpProtocolStore());
    await withSqlAcpStore(check);
  });
});
