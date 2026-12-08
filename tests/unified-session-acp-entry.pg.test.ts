/**
 * US11 inbound peer-protocol entry (migration map §2, ACP half of the
 * A2A/ACP row): 对端任务作为 Session 的 child Run + 参与者事实. Three
 * describes: (1) the projection over the REAL SqlSessionStore/PgSessionAdmission
 * twins and REAL agent_runs rows — conversation-key convergence, parentless
 * child discipline (an inbound editor turn never touches the live-mainline
 * slot), participant facts, replay idempotency, honest run_already_bound;
 * (2) the REAL AcpAgentRole over the SDK loopback with a scripted projection —
 * projection after the durable turn↔run binding (before routeRun/kick),
 * identical re-derivation on restart recovery, projection failure surfaces
 * honestly while the accept stays durable (heal + drain + recover converges),
 * crash-window resubmission projects too; (3) the plugin boundary forwarding —
 * defineAcpProtocolPlugin passes sessionProjection to the agent role (the
 * boundary where the A2A plugin silently dropped routeRun via a TS
 * excess-property spread bypass).
 *
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { newEntityId } from '@keeco/ids';
import { PgSessionAdmission, pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { Context } from '@keeco/cordis';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { ClientConnection, SessionNotification } from '@agentclientprotocol/sdk';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities,
  createRunHistoryReader,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  AcpAgentRole,
  InMemoryAcpProtocolStore,
  acpScopeKey,
  agentTurnDigest,
  executionPrincipalFromTransport,
  defineAcpProtocolPlugin,
  type AcpAuthorizationPort,
  type AcpScope,
  type AcpSessionProjection,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';
import { SessionAcpProjection, acpConversationSourceId } from '../apps/cli/src/acp-session.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-acp-entry';
const WORKSPACE = 'ws-1';

/** A real pending agent_runs row — the durable fact the projection binds. */
async function insertRun(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'acp-entry-test', $4, 'digest', 'pending',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [id, TENANT, WORKSPACE, `acp-test:${id}`]
  );
}

const AGENT_PIN = { agentId: 'agent-acp', installationId: 'inst-acp' };
const OWNER = { kind: 'user' as const, id: 'usr-acp' };
/** A representative acpScopeKey value (length-prefixed composite, opaque here). */
const SCOPE_KEY = acpScopeKey({
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  ownerSubjectKind: 'user',
  ownerSubjectId: 'user-alice'
});

function editorTurn(input: {
  runId: string;
  agentKey?: string;
  scopeKey?: string;
  sessionId?: string;
  owner?: { kind: 'user' | 'service'; id: string };
  prompt?: string;
  agent?: { agentId: string; installationId: string } | null;
}) {
  const sessionId = input.sessionId ?? 'sess-1';
  return {
    run: { id: input.runId, tenantId: TENANT, workspaceId: WORKSPACE },
    agentKey: input.agentKey ?? 'acp-agent',
    agent: input.agent === undefined ? AGENT_PIN : input.agent,
    sessionKey: `a:${sessionId}`,
    sessionId,
    scopeKey: input.scopeKey ?? SCOPE_KEY,
    ownerSubject: input.owner ?? OWNER,
    prompt: input.prompt ?? '  editor asks:   summarize the ledger '
  };
}

describePg('US11 acp session projection (editor turn = child Run + participant facts)', () => {
  const closeSchema: (() => Promise<unknown>)[] = [];
  let h: { pool: Pool; store: SqlSessionStore; projection: SessionAcpProjection };
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const pool = await openMigratedTestPool(config.database, closeSchema);
    const store = pgSessionStore(pool);
    const admission = new PgSessionAdmission(pool);
    h = { pool, store, projection: new SessionAcpProjection({ store, admission }) };
  }, 60_000);
  afterEach(async () => {
    // This suite owns the entire schema. Reset both the event log (no session
    // foreign key) and the two roots so each case sees an empty ledger.
    await h.pool.query('TRUNCATE session_events, sessions, agent_runs CASCADE');
  });
  afterAll(async () => {
    for (const close of closeSchema) await close();
  }, 60_000);

  it('converges one Session per conversation with roster facts and a parentless child run', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(editorTurn({ runId }));
    const alias = await h.store.resolveAlias(
      TENANT,
      'acp',
      acpConversationSourceId('acp-agent', SCOPE_KEY, 'sess-1')
    );
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerType: 'human',
      ownerId: 'usr-acp',
      title: 'editor asks: summarize the ledger',
      mainRunId: null
    });
    // Participant facts: the admitted boundary subject owns; the pinned
    // executing agent joins at the smallest scope (no history grant,
    // boundary at "now").
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(2);
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: 'human',
          principalId: 'usr-acp',
          role: 'owner'
        }),
        expect.objectContaining({
          principalType: 'agent',
          principalId: 'agent-acp',
          role: 'editor',
          historyGrant: false
        })
      ])
    );
    const row = await h.pool.query<{ run_role: string; parent_run_id: string | null }>(
      `SELECT run_role, parent_run_id FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]).toMatchObject({ run_role: 'child', parent_run_id: null });
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
  });

  it('a second turn in the same conversation binds another child — never a mainline', async () => {
    const first = newEntityId();
    const second = newEntityId();
    await insertRun(h.pool, first);
    await insertRun(h.pool, second);
    await h.projection.projectEditorTurn(editorTurn({ runId: first }));
    await h.projection.projectEditorTurn(editorTurn({ runId: second, prompt: 'second question' }));
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const rows = await h.pool.query<{ id: string; run_role: string; parent_run_id: string | null }>(
      `SELECT id, run_role, parent_run_id FROM agent_runs WHERE id IN ($1, $2)`,
      [first, second]
    );
    expect(rows.rows.map((r) => r.run_role).sort()).toEqual(['child', 'child']);
    // Inbound editor turns never enter the live-mainline slot (F03 root
    // discipline).
    const liveRoots = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE run_role IN ('root', 'continuation') AND parent_run_id IS NULL
         AND status IN ('pending', 'running', 'canceling')`
    );
    expect(Number(liveRoots.rows[0]!.count)).toBe(0);
    const alias = await h.store.resolveAlias(
      TENANT,
      'acp',
      acpConversationSourceId('acp-agent', SCOPE_KEY, 'sess-1')
    );
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.mainRunId).toBeNull();
  });

  it('namespaces conversation keys by agent, scope and protocol session', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(editorTurn({ runId }));
    const otherSession = newEntityId();
    await insertRun(h.pool, otherSession);
    await h.projection.projectEditorTurn(editorTurn({ runId: otherSession, sessionId: 'sess-2' }));
    const otherScope = newEntityId();
    await insertRun(h.pool, otherScope);
    await h.projection.projectEditorTurn(
      editorTurn({
        runId: otherScope,
        scopeKey: acpScopeKey({
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          ownerSubjectKind: 'user',
          ownerSubjectId: 'user-bob'
        })
      })
    );
    const otherAgent = newEntityId();
    await insertRun(h.pool, otherAgent);
    await h.projection.projectEditorTurn(editorTurn({ runId: otherAgent, agentKey: 'acp-other' }));
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(4);
  });

  it('machine principals own their conversations as service principals', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(
      editorTurn({ runId, owner: { kind: 'service', id: 'svc-machine' } })
    );
    const alias = await h.store.resolveAlias(
      TENANT,
      'acp',
      acpConversationSourceId('acp-agent', SCOPE_KEY, 'sess-1')
    );
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.ownerType).toBe('service');
    expect(session!.ownerId).toBe('svc-machine');
  });

  it('free agents leave no roster row — provenance stays in the run facts', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(editorTurn({ runId, agent: null }));
    const alias = await h.store.resolveAlias(
      TENANT,
      'acp',
      acpConversationSourceId('acp-agent', SCOPE_KEY, 'sess-1')
    );
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ principalType: 'human', principalId: 'usr-acp' });
    const row = await h.pool.query<{ session_id: string | null }>(
      `SELECT session_id FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]!.session_id).toBe(alias!.sessionId);
  });

  it('replaying the same turn projects nothing new', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(editorTurn({ runId }));
    await h.projection.projectEditorTurn(editorTurn({ runId }));
    const members = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_memberships WHERE principal_type = 'agent'`
    );
    expect(Number(members.rows[0]!.count)).toBe(1);
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE type = 'run.started'`
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
  });

  it('fails honestly when the run already belongs to another session', async () => {
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectEditorTurn(editorTurn({ runId, sessionId: 'sess-a' }));
    await expect(
      h.projection.projectEditorTurn(editorTurn({ runId, sessionId: 'sess-b' }))
    ).rejects.toMatchObject({ code: 'run_already_bound' });
  });
});

// ---- Agent-role glue over the SDK loopback ----------------------------------------------

const ALICE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-acp-entry',
  workspaceId: WORKSPACE
};
const CWD = '/tmp/keeco-acp-entry-test';

function makeAuthorization(): AcpAuthorizationPort {
  return {
    async authenticate({ metadata }) {
      return metadata['token'] === 'alice' ? ALICE : null;
    },
    async authorize() {
      return { allowed: true };
    },
    executionPrincipalOf: executionPrincipalFromTransport
  };
}

interface ProjectionSpy {
  readonly projection: AcpSessionProjection;
  readonly calls: Parameters<AcpSessionProjection['projectEditorTurn']>[0][];
  /** Shared event log: projection and routing land in ONE sequence. */
  readonly events: string[];
  fail(): void;
  heal(): void;
}

function spyProjection(events?: string[]): ProjectionSpy {
  const calls: Parameters<AcpSessionProjection['projectEditorTurn']>[0][] = [];
  const log = events ?? [];
  let failing = false;
  return {
    projection: {
      async projectEditorTurn(input) {
        // Recorded even when failing: the durable accept stands.
        calls.push(input);
        log.push(`project:${input.run.id}`);
        if (failing) throw new Error('projection failed');
      }
    },
    calls,
    events: log,
    fail() {
      failing = true;
    },
    heal() {
      failing = false;
    }
  };
}

interface GlueHarness {
  readonly spy: ProjectionSpy;
  readonly runService: AgentRunService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryAcpProtocolStore;
  readonly role: AcpAgentRole;
}

function makeGlueHarness(options: { model?: ModelClient } = {}): GlueHarness {
  const runStore = new InMemoryRunStore();
  const reader = createRunHistoryReader(runStore);
  const runService = new AgentRunService({
    store: runStore,
    targets: [
      new LocalTrustedTarget(
        options.model ?? new ScriptedModelAdapter([{ content: 'acp-entry-reply', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'acp-entry-test',
    scope: { tenantId: TENANT, workspaceId: WORKSPACE },
    workerId: 'w1',
    leaseTtlMs: 60_000,
    history: reader
  });
  const protocolStore = new InMemoryAcpProtocolStore();
  const spy = spyProjection();
  const role = new AcpAgentRole({
    authorization: makeAuthorization(),
    runService,
    runStore,
    protocolStore,
    history: reader,
    executionScope: { tenantId: TENANT, workspaceId: WORKSPACE },
    sessionProjection: spy.projection,
    config: {
      agentInfo: { name: 'keeco-acp-entry-test', version: '0.0.0' },
      profile: { agentKey: 'acp-agent', tools: ['test.echo'], agent: null },
      pollIntervalMs: 10,
      kickExecution: () => void runService.drain(50)
    }
  });
  return { spy, runService, runStore, protocolStore, role };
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
  const app = client({ name: 'acp-entry-test-client' });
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
        clientInfo: { name: 'acp-entry-test-client', version: '0.0.0' }
      })
  };
};

const newSession = (loopback: Loopback) =>
  loopback.clientConn.agent.request(methods.agent.session.new, { cwd: CWD, mcpServers: [] });

const prompt = (loopback: Loopback, sessionId: string, text: string) =>
  loopback.clientConn.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }]
  });

/** Captures a rejected JSON-RPC response as {code, message}. */
async function rpcError(promise: Promise<unknown>): Promise<{
  code: number | undefined;
  message: string;
}> {
  try {
    await promise;
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown };
    return {
      code: typeof candidate.code === 'number' ? candidate.code : undefined,
      message: String(candidate.message ?? error)
    };
  }
  throw new Error('expected the request to fail, but it succeeded');
}

async function until(assertion: () => boolean | Promise<boolean>, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await assertion()) return;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('US11 acp agent-role glue (projection after the durable turn↔run binding)', () => {
  it('projects every accepted turn with the conversation identity re-derived from persisted facts', async () => {
    const h = makeGlueHarness();
    cleanup.push(() => h.role.close());
    const loopback = await openLoopback(h.role);
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const first = (await prompt(loopback, sessionId, 'hello over acp')) as { stopReason: string };
    expect(first.stopReason).toBe('end_turn');
    const second = (await prompt(loopback, sessionId, 'second question')) as { stopReason: string };
    expect(second.stopReason).toBe('end_turn');
    expect(h.spy.calls).toHaveLength(2);
    const turns = await h.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns).toHaveLength(2);
    expect(h.spy.calls.map((call) => call.run.id).sort()).toEqual(
      [...turns]
        .map((turn) => turn.runId!)
        .filter(Boolean)
        .sort()
    );
    for (const call of h.spy.calls) {
      expect(call).toEqual({
        run: call.run,
        agentKey: 'acp-agent',
        agent: null,
        sessionKey: `a:${sessionId}`,
        sessionId,
        scopeKey: acpScopeKey({
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          ownerSubjectKind: 'user',
          ownerSubjectId: 'user-alice'
        }),
        ownerSubject: { kind: 'user', id: 'user-alice' },
        prompt: call.prompt
      });
    }
    expect(h.spy.calls.map((call) => call.prompt)).toEqual(['hello over acp', 'second question']);
  });

  it('projects before routeRun — the routing decision follows the durable projection', async () => {
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'acp-seq-reply', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'acp-entry-seq-test',
      scope: { tenantId: TENANT, workspaceId: WORKSPACE },
      workerId: 'w1',
      leaseTtlMs: 60_000,
      history: createRunHistoryReader(runStore)
    });
    const events: string[] = [];
    const routed: string[] = [];
    const spy = spyProjection(events);
    const role = new AcpAgentRole({
      authorization: makeAuthorization(),
      runService,
      runStore,
      protocolStore: new InMemoryAcpProtocolStore(),
      history: createRunHistoryReader(runStore),
      executionScope: { tenantId: TENANT, workspaceId: WORKSPACE },
      sessionProjection: spy.projection,
      routeRun: async (run) => {
        routed.push(run.id);
        events.push(`route:${run.id}`);
        return 'legacy';
      },
      config: {
        agentInfo: { name: 'keeco-acp-entry-test', version: '0.0.0' },
        profile: { agentKey: 'acp-agent', tools: ['test.echo'], agent: null },
        pollIntervalMs: 10,
        kickExecution: () => void runService.drain(50)
      }
    });
    cleanup.push(() => role.close());
    const loopback = await openLoopback(role);
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const done = (await prompt(loopback, sessionId, 'sequencing probe')) as { stopReason: string };
    expect(done.stopReason).toBe('end_turn');
    expect(routed).toHaveLength(1);
    expect(events).toEqual([`project:${routed[0]}`, `route:${routed[0]}`]);
  });

  it('a projection failure rejects honestly after the durable accept; heal + drain + recover converge', async () => {
    const h = makeGlueHarness();
    cleanup.push(() => h.role.close());
    h.spy.fail();
    const loopback = await openLoopback(h.role);
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const failure = await rpcError(prompt(loopback, sessionId, 'heal me'));
    expect(failure.message).toContain('projection failed');

    // The durable accept stands: the turn is claimed AND run-bound.
    const turns = await h.protocolStore.listTurns(`a:${sessionId}`);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.runId).not.toBeNull();
    expect(turns[0]!.state).toBe('running');
    expect(h.spy.calls).toHaveLength(1);

    // Heal the projection, advance the ledger (the kick never fired — the
    // failure preceded it), then restart recovery: it re-derives the SAME
    // input from persisted facts, re-projects idempotently and settles.
    h.spy.heal();
    await h.runService.drain(50);
    const recovered = await h.role.recover();
    expect(recovered.settled).toBe(1);
    expect(h.spy.calls).toHaveLength(2);
    expect(h.spy.calls[1]).toEqual(h.spy.calls[0]);
    const settled = await h.protocolStore.listTurns(`a:${sessionId}`);
    expect(settled[0]!.state).toBe('succeeded');
    // Idempotent: nothing left to do on the next pass.
    const again = await h.role.recover();
    expect(again).toEqual({ resubmitted: 0, settled: 0, refused: 0 });
    expect(h.spy.calls).toHaveLength(2);
  });

  it('crash-window resubmission projects the recovered turn', async () => {
    const runStore = new InMemoryRunStore();
    const protocolStore = new InMemoryAcpProtocolStore();
    const reader = createRunHistoryReader(runStore);
    const scope: AcpScope = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerSubjectKind: 'user',
      ownerSubjectId: 'user-alice'
    };
    const events: string[] = [];
    const spy = spyProjection(events);
    const generation = (n: number) => {
      const runService = new AgentRunService({
        store: runStore,
        targets: [
          new LocalTrustedTarget(
            new ScriptedModelAdapter([{ content: 'acp-crash-reply', toolCalls: [] }]),
            builtinTestCapabilities()
          )
        ],
        authority: `acp-entry-test-gen${n}`,
        scope: { tenantId: TENANT, workspaceId: WORKSPACE },
        workerId: `w-gen${n}`,
        leaseTtlMs: 60_000,
        history: reader
      });
      const role = new AcpAgentRole({
        authorization: makeAuthorization(),
        runService,
        runStore,
        protocolStore,
        history: reader,
        executionScope: { tenantId: TENANT, workspaceId: WORKSPACE },
        sessionProjection: spy.projection,
        config: {
          agentInfo: { name: 'keeco-acp-entry-test', version: '0.0.0' },
          profile: { agentKey: 'acp-agent', tools: ['test.echo'], agent: null },
          pollIntervalMs: 10,
          kickExecution: () => void runService.drain(50)
        }
      });
      return { runService, role };
    };

    // Generation 1 completes turn 1 for real (projected).
    const gen1 = generation(1);
    const loopback = await openLoopback(gen1.role);
    await loopback.initialize();
    const session = (await newSession(loopback)) as { sessionId: string };
    const first = (await prompt(loopback, session.sessionId, 'crash-q1')) as { stopReason: string };
    expect(first.stopReason).toBe('end_turn');
    expect(spy.calls).toHaveLength(1);
    const sessionKey = `a:${session.sessionId}`;

    // Crash window: turn 2 claimed in the store, the process dies before the
    // run submit. Generation 1 closes (admission) without settling it.
    const seeded = await protocolStore.claimTurn({
      sessionKey,
      scope,
      connectionId: 'seed-crash-connection',
      role: 'agent',
      idempotencyKey: `seed:${sessionKey}:${Date.now()}:${Math.random()}`,
      promptDigest: agentTurnDigest({
        agentKey: 'acp-agent',
        promptText: 'crash-q2',
        tools: ['test.echo']
      }),
      promptText: 'crash-q2',
      now: new Date()
    });
    expect(seeded.outcome).toBe('claimed');
    await gen1.role.close();

    // Generation 2 over the SAME stores recovers from persisted facts only —
    // the resubmitted turn projects through the same single method.
    const gen2 = generation(2);
    cleanup.push(() => gen2.role.close());
    const recovered = await gen2.role.recover();
    expect(recovered.resubmitted).toBe(1);
    expect(spy.calls).toHaveLength(2);
    expect(spy.calls[1]!.prompt).toBe('crash-q2');
    expect(spy.calls[1]!.sessionKey).toBe(sessionKey);
    expect(spy.calls[1]!.ownerSubject).toEqual({ kind: 'user', id: 'user-alice' });
    await until(async () => {
      const turns = await protocolStore.listTurns(sessionKey);
      return turns.every((turn) => turn.state === 'succeeded');
    });
    const again = await gen2.role.recover();
    expect(again).toEqual({ resubmitted: 0, settled: 0, refused: 0 });
    expect(spy.calls).toHaveLength(2);
  });
});

// ---- Plugin boundary forwarding ----------------------------------------------------------

describe('US11 acp plugin boundary forwards sessionProjection to the agent role', () => {
  it('a turn driven through the mounted Cordis plugin reaches the projection port', async () => {
    const runStore = new InMemoryRunStore();
    const runService = new AgentRunService({
      store: runStore,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'acp-plugin-reply', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'acp-entry-plugin-test',
      scope: { tenantId: TENANT, workspaceId: WORKSPACE },
      workerId: 'w1',
      leaseTtlMs: 60_000,
      history: createRunHistoryReader(runStore)
    });
    const spy = spyProjection();
    const cordis = new Context();
    const fiber = cordis.plugin(
      defineAcpProtocolPlugin(
        {
          authorization: makeAuthorization(),
          protocolStore: new InMemoryAcpProtocolStore(),
          runService,
          runStore,
          sessionProjection: spy.projection
        },
        {
          agent: { agentInfo: { name: 'keeco-acp-entry-test', version: '0.0.0' } },
          profile: { agentKey: 'acp-agent', tools: ['test.echo'], agent: null },
          client: {},
          clientInfo: { name: 'acp-entry-test-client', version: '0.0.0' },
          kickExecution: () => void runService.drain(50)
        }
      )
    );
    await fiber;
    cleanup.push(async () => {
      await fiber.dispose();
    });
    const loopback = await openLoopback(cordis.acpProtocol.agentRole);
    await loopback.initialize();
    const { sessionId } = (await newSession(loopback)) as { sessionId: string };
    const done = (await prompt(loopback, sessionId, 'through the plugin')) as {
      stopReason: string;
    };
    expect(done.stopReason).toBe('end_turn');
    // The forwarding this suite exists for: without the explicit deps field
    // + conditional spread in AcpProtocolService, this call never fires (the
    // A2A plugin dropped routeRun at exactly this boundary).
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.sessionKey).toBe(`a:${sessionId}`);
    expect(spy.calls[0]!.prompt).toBe('through the plugin');
  });
});
