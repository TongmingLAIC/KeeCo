import { historicalLoopDecisions } from './helpers/historical-loop-decisions.js';
import type { Agent } from '@keeco/harness/runtime/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { SqliteRunStore, ExecutionCapacity } from '@keeco/agent-runtime';
import {
  HarnessHost,
  ModuleResolver,
  AGENT_COMPLETION_DECISION,
  resumeHumanLoopDecision,
  foldInputProcessing
} from '@keeco/harness';
import { LlmAdapter } from '@keeco/harness/runtime/models';
import { SessionId } from '@keeco/harness/runtime/session';
import {
  createUserMessage,
  ToolCallId,
  type StreamChunk,
  type GenerateOptions
} from '@keeco/harness/runtime/types';
import {
  HumanDecisions,
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence
} from '@keeco/plugin-platform';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  recordSessionDecisions
} from '@keeco/execution-plane';
import { registerHumanDecisionRoutes } from '../apps/api/src/human-decisions.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  ScriptedGovernedClient,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
class Model extends LlmAdapter {
  calls = 0;
  constructor(
    readonly failingTool = false,
    readonly failingModel = false
  ) {
    super();
  }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = ++this.calls;
    if (this.failingModel && call === 1) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'provider throttled' } }
      };
      return;
    }
    if (this.failingTool && call === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: ToolCallId('call'),
        name: 'effect',
        argumentsDelta: '{}'
      };
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId('call'), name: 'effect', arguments: '{}' }
      };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'done' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function fixture(failure: boolean | 'model' = false, allowRetry = false) {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-human-decision-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'isolated.db');
  let db = await SqliteDatabase.open(dbPath);
  let host = new HarnessHost();
  cleanups.push(async () => {
    await host.close();
    await db.close();
  });
  const actor = await ensureTestLocalOwner(db);
  const sessionId = newEntityId();
  const runId = newEntityId();
  const runtimeId = newEntityId();
  const publicationId = newEntityId();
  const workspaceId = newEntityId();
  let runs = await SqliteRunStore.open(db);
  let authorized = true;
  const authority = {
    getRun: (id: string) => runs.getRun(id),
    revalidateSessionRun: async () =>
      authorized
        ? { ok: true as const }
        : { ok: false as const, reason: 'revoked', message: 'revoked' }
  };
  await db.transaction([
    {
      sql: 'CREATE TABLE sessions(id TEXT PRIMARY KEY,tenant_id TEXT,owner_type TEXT,owner_id TEXT,lifecycle TEXT,stop_epoch INTEGER)'
    },
    {
      sql: 'CREATE TABLE session_memberships(session_id TEXT,tenant_id TEXT,principal_type TEXT,principal_id TEXT,status TEXT)'
    },
    {
      sql: "INSERT INTO sessions VALUES (?,?,'human',?,'open',0)",
      params: [sessionId, actor.tenantId, actor.userId]
    }
  ]);
  await runs.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: actor.tenantId,
    workspaceId,
    authority: 'local',
    idempotencyKey: 'human-test',
    idempotencyDigest: 'test',
    prompt: 'do work',
    tools: [],
    budget: { maxCalls: 20, maxAttemptsPerCall: 3, runDeadlineMs: 3600_000 },
    binding: null,
    principal: {
      tenantId: actor.tenantId,
      workspaceId,
      subject: { kind: 'user', id: actor.userId },
      source: 'http-session',
      delegatedBy: null
    },
    history: null,
    now: new Date()
  });
  // Resource authorization is a controllable port; ownership, CAS, identity and persistence are real SQLite.
  await db.query(
    "UPDATE agent_runs SET input=json_set(input,'$.sessionContext',json(?)),session_id=?,session_stop_epoch=0,status='running' WHERE id=?",
    [JSON.stringify({ sessionId }), sessionId, runId]
  );
  await db.query(
    `INSERT INTO agent_session_mappings(run_id,runtime_session_id,tenant_id,conversation_id,publication_id,generation_id,created_at,updated_at,writer_fence)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      runId,
      runtimeId,
      actor.tenantId,
      sessionId,
      publicationId,
      'fixture',
      new Date().toISOString(),
      new Date().toISOString(),
      'fixture-fence'
    ]
  );
  let decisions = new HumanDecisions(sqliteEngine(db), authority, undefined, 'local-owner', db);
  await decisions.initialize();
  await decisions.setPreferences(sessionId, actor, {
    completion: failure ? 'automatic' : 'human',
    recovery: 'human',
    revision: 0
  });
  const model = new Model(failure === true, failure === 'model');
  const effects = vi.fn(async () => {
    throw new Error('effect outcome unknown');
  });
  const mount = async () => {
    const generation = await host.prepare({
      publicationId,
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' }),
      sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
    });
    const ctx = generation.internalContext();
    historicalLoopDecisions(ctx);
    ctx.decision.registerProvider(decisions.provider);
    ctx.llm.registerAdapter(['fixture'], model);
    if (allowRetry) ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }));
    ctx.provide('approval', {
      check: async (execution) =>
        execution.name === 'effect'
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'outside decision fixture grant' },
      request: async () => {
        throw new Error('No approval interaction expected');
      }
    });
    ctx.tools.register({
      name: 'effect',
      description: 'effect',
      sideEffect: 'external-unknown',
      parameters: { type: 'object' },
      output: { schema: { type: 'null' }, render: () => [] },
      execute: effects
    });
    return ctx;
  };
  // Reproduce the old producer only inside this migration fixture. Production setup is inert.
  const setupHistorical = async (agent: Agent) => {
    const prefs = await decisions.preferences(sessionId);
    const policies: Record<string, import('@keeco/harness').DecisionPolicy> = {};
    for (const [point, mode] of [
      ['agent.turn.complete', prefs.completion],
      ['agent.failure.recover', prefs.recovery]
    ])
      if (mode === 'human')
        policies[point!] = {
          version: `historical-${prefs.revision}`,
          provider: { id: decisions.provider.id, version: decisions.provider.version },
          mode: 'enforce',
          timeoutMs: 5000,
          maxContinuations: 10
        };
    agent.ctx.get('decision')!.configureSession(agent.session, policies);
  };
  let ctx = await mount();
  const handle = await ctx.agents.create({
    sessionId: SessionId(runtimeId),
    agentOptions: { provider: 'fixture', model: 'fixture' },
    setup: async (_ctx, agent) => setupHistorical(agent)
  });
  handle.agent.followup(
    createUserMessage({
      source: { kind: 'user', inputId: 'input' },
      content: [{ type: 'text', text: 'do work' }]
    })
  );
  await handle.agent.whenIdle();
  const unrecoverable = failure === 'model' && !allowRetry;
  expect(handle.agent.session.workingEvents().at(-1)).toMatchObject({
    type: 'turn/end',
    data: { reason: { kind: unrecoverable ? 'error' : 'waiting-decision' } }
  });
  expect(foldInputProcessing(handle.agent.session.workingEvents()).unresolved.has('input')).toBe(
    true
  );
  const pending = (await decisions.list(sessionId, actor))[0]!;
  const restart = async () => {
    await handle.dispose();
    await host.close();
    await db.close();
    db = await SqliteDatabase.open(dbPath);
    runs = await SqliteRunStore.open(db);
    decisions = new HumanDecisions(sqliteEngine(db), authority, undefined, 'local-owner', db);
    await decisions.initialize();
    host = new HarnessHost();
    ctx = await mount();
  };
  const resume = async () => {
    const resumed = await ctx.agents.resume({
      resumeSessionId: SessionId(runtimeId),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      setup: async (_ctx, agent) => setupHistorical(agent),
      recover: async (agent, signal) => {
        await resumeHumanLoopDecision(agent, signal);
      }
    });
    return resumed;
  };
  return {
    actor,
    sessionId,
    runId,
    pending,
    model,
    effects,
    handle,
    restart,
    resume,
    get db() {
      return db;
    },
    get decisions() {
      return decisions;
    },
    get runs() {
      return runs;
    },
    revoke: () => {
      authorized = false;
    }
  };
}

describe('human decision durable inbox, API authority and recovery', () => {
  it('answers after reopening SQLite, then completes without another model call', async () => {
    const f = await fixture();
    await f.restart();
    expect(await f.decisions.waiting(f.runId)).toBe(true);
    const app = Fastify();
    const wake = vi.fn(async () => {});
    registerHumanDecisionRoutes(app, { decisions: f.decisions, actorOf: () => f.actor, wake });
    cleanups.push(() => app.close());
    const url = `/api/v1/sessions/${f.sessionId}/human-decisions/${f.pending.id}/answer`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          payload: { digest: f.pending.digest, choice: 'complete', accountId: 'spoof' }
        })
      ).statusCode
    ).toBe(400);
    const responses = await Promise.all(
      [1, 2].map(() =>
        app.inject({
          method: 'POST',
          url,
          payload: { digest: f.pending.digest, choice: 'complete' }
        })
      )
    );
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(responses.map((r) => r.json().duplicate).sort()).toEqual([false, true]);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          payload: { digest: f.pending.digest, choice: 'continue' }
        })
      ).statusCode
    ).toBe(409);
    const resumed = await f.resume();
    expect(
      resumed.agent.session.workingEvents().findLast((event) => event.type === 'decision/settled')
    ).toMatchObject({ data: { outcome: 'completed' } });
    await f.decisions.sync(resumed.agent);
    const appendEvents = vi.fn(async () => []);
    const run = (await f.runs.getRun(f.runId))!;
    await recordSessionDecisions({ appendEvents }, run, resumed.agent);
    expect(appendEvents).toHaveBeenCalledWith({ tenantId: f.actor.tenantId }, f.sessionId, [
      expect.objectContaining({
        type: 'decision.recorded',
        payload: expect.objectContaining({
          runId: f.runId,
          decision: {
            id: f.pending.id,
            point: 'agent.turn.complete',
            providerKind: 'human',
            choice: 'complete',
            status: 'applied'
          }
        })
      })
    ]);
    const firstProjection = appendEvents.mock.calls;
    appendEvents.mockClear();
    await recordSessionDecisions({ appendEvents }, run, resumed.agent);
    expect(appendEvents.mock.calls).toEqual(firstProjection);
    expect((await f.decisions.list(f.sessionId, f.actor))[0]).toMatchObject({
      status: 'consumed',
      answeredBy: f.actor.ownerId,
      choice: 'complete'
    });
    expect(f.model.calls).toBe(1);
    await resumed.dispose();
  });

  it('replans after a failed tool without repeating its effect', async () => {
    const f = await fixture(true);
    await f.restart();
    expect(f.pending.candidates).toEqual(['replan', 'block']);
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'replan'
    });
    const resumed = await f.resume();
    resumed.agent.resumePending();
    await resumed.agent.whenIdle();
    expect(f.effects).toHaveBeenCalledTimes(1);
    expect(f.model.calls).toBe(2);
    await f.decisions.sync(resumed.agent);
    const history = await f.decisions.automaticHistory(f.sessionId, f.actor);
    const appendEvents = vi.fn(async () => []);
    await recordSessionDecisions({ appendEvents }, (await f.runs.getRun(f.runId))!, resumed.agent);
    expect(appendEvents).toHaveBeenCalledWith(
      { tenantId: f.actor.tenantId },
      f.sessionId,
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            runId: f.runId,
            decision: expect.objectContaining({
              point: 'agent.turn.complete',
              choice: 'complete',
              status: 'applied'
            })
          })
        })
      ])
    );
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          point: AGENT_COMPLETION_DECISION,
          choice: 'complete',
          status: 'applied'
        })
      ])
    );
    await f.decisions.sync(resumed.agent);
    expect(await f.decisions.automaticHistory(f.sessionId, f.actor)).toEqual(history);
    await expect(
      f.decisions.automaticHistory(f.sessionId, { ...f.actor, ownerId: newEntityId() })
    ).rejects.toThrow('decision_not_found');
    await resumed.dispose();
  });

  it('keeps the original binding after preferences change, continues once and asks again', async () => {
    const f = await fixture();
    await f.decisions.setPreferences(f.sessionId, f.actor, {
      completion: 'automatic',
      recovery: 'automatic',
      revision: 1
    });
    await f.restart();
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'continue'
    });
    const resumed = await f.resume();
    resumed.agent.resumePending();
    await resumed.agent.whenIdle();
    await f.decisions.sync(resumed.agent);
    const appendEvents = vi.fn(async () => []);
    await recordSessionDecisions({ appendEvents }, (await f.runs.getRun(f.runId))!, resumed.agent);
    expect(appendEvents).toHaveBeenCalledWith(
      { tenantId: f.actor.tenantId },
      f.sessionId,
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            runId: f.runId,
            decision: expect.objectContaining({
              point: 'agent.turn.complete',
              providerKind: 'human',
              choice: 'continue',
              status: 'applied'
            })
          })
        })
      ])
    );
    expect(appendEvents).toHaveBeenCalledTimes(2);
    const next = (await f.decisions.list(f.sessionId, f.actor)).find(
      (item) => item.status === 'pending'
    )!;
    expect(next.id).not.toBe(f.pending.id);
    expect(f.model.calls).toBe(2);
    await resumed.dispose();
  });

  it.each([true, false])('offers retry only with the host permission (%s)', async (allowed) => {
    const f = await fixture('model', allowed);
    if (!allowed) {
      expect(await f.decisions.list(f.sessionId, f.actor)).toEqual([]);
      expect(await f.decisions.waiting(f.runId)).toBe(false);
      expect(f.model.calls).toBe(1);
      return;
    }
    expect(f.pending.candidates).toContain('retry');
    await f.restart();
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'retry'
    });
    const resumed = await f.resume();
    resumed.agent.resumePending();
    await resumed.agent.whenIdle();
    expect(f.model.calls).toBe(2);
    await resumed.dispose();
  });

  it('reopens an undecided wait without running the model or completing the input', async () => {
    const f = await fixture();
    await f.restart();
    const resumed = await f.resume();
    expect(f.model.calls).toBe(1);
    expect(foldInputProcessing(resumed.agent.session.workingEvents()).unresolved.has('input')).toBe(
      true
    );
    expect(await f.decisions.waiting(f.runId)).toBe(true);
    await resumed.dispose();
  });

  it('settles an expired decision as failure without another model request', async () => {
    const f = await fixture();
    await f.restart();
    await f.db.query(
      "UPDATE human_decision_requests SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
      [f.pending.id]
    );
    expect(await f.decisions.readyRunIds()).toEqual([f.runId]);
    const resumed = await f.resume();
    expect(
      resumed.agent.session.workingEvents().findLast((e) => e.type === 'decision/settled')
    ).toMatchObject({ data: { outcome: 'error', reason: 'human_decision_expired' } });
    expect(foldInputProcessing(resumed.agent.session.workingEvents()).completed.has('input')).toBe(
      true
    );
    expect(f.model.calls).toBe(1);
    await resumed.dispose();
  });

  it('rejects a saved core receipt when input changed before it could be applied', async () => {
    const f = await fixture();
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'complete'
    });
    await f.handle.agent.ctx
      .get('decision')!
      .refreshHuman(f.handle.agent.session, f.pending.id, new AbortController().signal);
    await f.restart();
    await f.db.query(
      "INSERT INTO agent_run_inputs(run_id,input_id,input_seq,content,created_at) VALUES (?,?,1,'changed',?)",
      [f.runId, newEntityId(), new Date().toISOString()]
    );
    const resumed = await f.resume();
    expect(
      resumed.agent.session.workingEvents().findLast((e) => e.type === 'decision/settled')
    ).toMatchObject({ data: { outcome: 'error', reason: 'human_decision_stale' } });
    expect(f.model.calls).toBe(1);
    await resumed.dispose();
  });

  it('revalidates authorization after a saved answer, before waking', async () => {
    const f = await fixture();
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'complete'
    });
    await f.restart();
    f.revoke();
    await expect(f.resume()).rejects.toThrow('decision_authorization_revoked');
    expect(f.model.calls).toBe(1);
  });

  it('replays the durable answer outbox on startup when immediate waking was lost', async () => {
    const f = await fixture();
    await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
      digest: f.pending.digest,
      choice: 'complete'
    });
    await f.restart();
    const app = Fastify();
    const wake = vi.fn(async () => {});
    registerHumanDecisionRoutes(app, { decisions: f.decisions, actorOf: () => f.actor, wake });
    cleanups.push(() => app.close());
    await app.ready();
    await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(f.runId));
  });

  it('rejects foreign owners and accounts, revoked resource authority, stale input and elapsed deadlines', async () => {
    const f = await fixture();
    for (const subject of [{ ownerId: newEntityId() }, { accountId: newEntityId() }]) {
      await expect(
        f.decisions.answer(
          f.sessionId,
          f.pending.id,
          { tenantId: f.actor.tenantId, userId: f.actor.userId, ...subject },
          { digest: f.pending.digest, choice: 'complete' }
        )
      ).rejects.toThrow('decision_not_found');
    }
    await expect(
      f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
        digest: 'different',
        choice: 'complete'
      })
    ).rejects.toThrow('decision_request_conflict');
    f.revoke();
    await expect(
      f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
        digest: f.pending.digest,
        choice: 'complete'
      })
    ).rejects.toThrow('decision_authorization_revoked');
    expect((await f.decisions.list(f.sessionId, f.actor))[0]?.status).toBe('pending');
  });

  it.each(['expired', 'changed-input', 'stopped'] as const)(
    'refuses %s and preserves the original unanswered fact',
    async (mode) => {
      const f = await fixture();
      if (mode === 'expired')
        await f.db.query(
          "UPDATE human_decision_requests SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
          [f.pending.id]
        );
      if (mode === 'changed-input')
        await f.db.query(
          "INSERT INTO agent_run_inputs(run_id,input_id,input_seq,content,created_at) VALUES (?,?,1,'new instruction',?)",
          [f.runId, 'new', new Date().toISOString()]
        );
      if (mode === 'stopped')
        await f.db.query('UPDATE sessions SET stop_epoch=1 WHERE id=?', [f.sessionId]);
      await expect(
        f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
          digest: f.pending.digest,
          choice: 'complete'
        })
      ).rejects.toThrow();
      expect((await f.decisions.list(f.sessionId, f.actor))[0]?.answeredBy).toBeNull();
    }
  );
});

it.each([
  { choice: 'complete', crash: false, limit: 2 },
  { choice: 'block', crash: false, limit: 2 },
  { choice: 'block', crash: true, limit: 2 },
  { choice: 'continue', crash: false, limit: 0 }
] as const)('releases the slot and settles once: %o', async ({ choice, crash, limit }) => {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'human-test' });
  const client = new ScriptedGovernedClient(ledger.events);
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: 'human-test',
    publicationId: 'human-pub',
    entries: [{ id: 'persist', name: 'persist' }],
    moduleResolver: fixtureResolver(
      new Map([['persist', createMemoryPersistencePlugin('persist', [], table)]])
    )
  });
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
      return bound ? invocationFor(bound, input.callId) : null;
    }
  });
  let answered = false;
  const provider = {
    id: 'human-test',
    version: '1',
    kind: 'human' as const,
    evaluate: async () =>
      answered
        ? { status: 'resolved' as const, choice }
        : {
            status: 'pending' as const,
            reason: 'human_review',
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          }
  };
  historicalLoopDecisions(generation.internalContext());
  generation.internalContext().decision.registerProvider(provider);
  generation.internalContext().decision.configure(AGENT_COMPLETION_DECISION, {
    version: '1',
    provider: { id: provider.id, version: '1' },
    mode: 'enforce',
    timeoutMs: 1000,
    maxContinuations: limit
  });
  const capacity = new ExecutionCapacity(1);
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger, executionSlots: capacity });
  cleanups.push(async () => {
    await orchestrator.dispose();
    await bootstrap.close();
  });
  ledger.seedRun('run-human');
  const start = {
    ownership: {
      tenantId: 'tenant',
      conversationId: 'conversation',
      runId: 'run-human',
      runtimeSessionId: 'runtime-human',
      publicationId: 'human-pub',
      generationId: 'fixture',
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: false
  };
  const settled = vi.fn(async () => {});
  const first = await orchestrator.selectOrCreate(start, settled);
  if (first.path !== 'bridge') throw new Error('missing bridge');
  await orchestrator.deliver('run-human', 'input-human', 'do work');
  await vi.waitFor(() => expect(capacity.inFlight).toBe(0));
  expect(settled).not.toHaveBeenCalled();
  expect((await ledger.loadRunInputs('run-human'))[0]?.processedAt).toBeUndefined();
  if (crash) {
    const log = table.peek('runtime-human')!;
    expect(log.at(-1)?.type).toBe('turn/end');
    log.pop(); // Persisted decision, crash before its waiting turn/end.
  }
  answered = true;
  await orchestrator.selectOrCreate({ ...start, resume: true }, settled);
  await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  if (choice === 'block')
    expect(settled).toHaveBeenCalledWith(
      'run-human',
      expect.objectContaining({ controlFailure: 'human_decision_block' })
    );
  if (choice === 'continue')
    expect(settled).toHaveBeenCalledWith(
      'run-human',
      expect.objectContaining({ controlFailure: 'human_decision_continuation_limit' })
    );
  expect(client.calls).toHaveLength(1);
  expect((await ledger.loadRunInputs('run-human'))[0]?.processedAt).toBeDefined();
});

it('a human stop wins over an earlier successful receipt in the SQLite run settlement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-human-settle-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, 'isolated.db'));
  cleanups.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  const ledger = localRunLedger(db);
  await db.query('CREATE TABLE session_aliases(session_id TEXT,source_kind TEXT)');
  const runId = newEntityId();
  const tenantId = newEntityId();
  const now = new Date();
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId,
    workspaceId: newEntityId(),
    authority: 'local',
    idempotencyKey: 'settle',
    idempotencyDigest: 'settle',
    prompt: 'work',
    tools: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3600_000 },
    binding: null,
    principal: null,
    history: null,
    now
  });
  const runtimeSessionId = newEntityId();
  const claim = await ledger.claimQueuedRun({
    runId,
    tenantId,
    runtimeSessionId,
    conversationId: newEntityId(),
    publicationId: newEntityId(),
    generationId: 'fixture',
    createdAt: now.toISOString()
  });
  expect(claim.claimed).toBe(true);
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
  const callId = newEntityId(),
    attemptId = newEntityId();
  await ledger.beginDispatch({
    ownership,
    callId,
    attemptId,
    providerOrTool: 'fixture',
    kind: 'model'
  });
  await ledger.recordReceipt(
    {
      runId,
      callId,
      attemptId,
      providerOrTool: 'fixture',
      kind: 'model',
      dispatchState: 'in-flight',
      writerFence: ownership.writerFence,
      intentRecordedAt: now.toISOString()
    },
    { outcome: 'succeeded', result: { text: 'unverified answer' } }
  );
  expect(
    await ledger.settleBridgedRun(runId, {
      output: null,
      writerFence: ownership.writerFence,
      forceFailure: true,
      failureCode: 'human_decision_block'
    })
  ).toEqual({ settled: true, outcome: 'failed' });
  expect((await store.getRun(runId))?.status).toBe('failed');
});

it('re-registers the human provider when the default generation is replaced', async () => {
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'decision-reload' });
  cleanups.push(() => bootstrap.close());
  const evaluate = vi.fn(async () => ({
    status: 'pending' as const,
    reason: 'human_review',
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  }));
  bootstrap.registerDecisionProvider({ id: 'reload-human', version: '1', kind: 'human', evaluate });
  const mount = () =>
    bootstrap.mount({
      role: 'api',
      ownerId: 'decision-reload',
      publicationId: newEntityId(),
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' })
    });
  await mount();
  await bootstrap.releaseDefault();
  const generation = await mount();
  const ctx = generation.internalContext();
  historicalLoopDecisions(ctx);
  ctx.decision.configure(AGENT_COMPLETION_DECISION, {
    version: '1',
    provider: { id: 'reload-human', version: '1' },
    mode: 'enforce',
    timeoutMs: 1000,
    maxContinuations: 1
  });
  ctx.llm.registerAdapter(['fixture'], new Model());
  const handle = await ctx.agents.create({
    sessionId: SessionId(newEntityId()),
    agentOptions: { provider: 'fixture', model: 'fixture' }
  });
  handle.agent.followup(
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
  );
  await handle.agent.whenIdle();
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(handle.agent.session.workingEvents().findLast((e) => e.type === 'turn/end')).toMatchObject(
    { data: { reason: { kind: 'waiting-decision' } } }
  );
  await handle.dispose();
});

it('persists local owner strategies, inherits them in new sessions and rejects stale or foreign writes', async () => {
  const f = await fixture();
  const initial = await f.decisions.readAccountPreferences(f.actor);
  const saved = await f.decisions.setAccountPreferences(f.actor, {
    ...initial,
    completion: 'automatic',
    recovery: 'automatic'
  });
  const sessionId = newEntityId();
  await f.db.query("INSERT INTO sessions VALUES (?,?,'human',?,'open',0)", [
    sessionId,
    f.actor.tenantId,
    f.actor.userId
  ]);
  expect(await f.decisions.preferences(sessionId)).toEqual(saved);
  await expect(f.decisions.setAccountPreferences(f.actor, initial)).rejects.toThrow(
    'decision_revision_conflict'
  );
  await expect(
    f.decisions.setAccountPreferences({ ...f.actor, ownerId: newEntityId() }, saved)
  ).rejects.toThrow('decision_not_found');
  await f.restart();
  expect(await f.decisions.readAccountPreferences(f.actor)).toEqual(saved);
  // Owner settings apply to future tasks in existing sessions as well.
  expect(await f.decisions.preferences(f.sessionId)).toEqual(saved);
  await expect(
    f.decisions.setPreferences(f.sessionId, f.actor, { ...saved, completion: 'human' })
  ).rejects.toThrow('decision_account_policy_active');
});

it('projects the pending human boundary at the original conversation position before answering', async () => {
  const f = await fixture();
  const appendEvents = vi.fn(async () => []);
  const run = (await f.runs.getRun(f.runId))!;
  await recordSessionDecisions({ appendEvents }, run, f.handle.agent);
  expect(appendEvents).toHaveBeenCalledWith({ tenantId: f.actor.tenantId }, f.sessionId, [
    expect.objectContaining({
      type: 'decision.requested',
      itemId: `decision:${f.pending.id}`,
      payload: expect.objectContaining({
        decision: {
          id: f.pending.id,
          point: 'agent.turn.complete',
          providerKind: 'human',
          choice: null,
          status: 'pending'
        }
      })
    })
  ]);
  await f.decisions.answer(f.sessionId, f.pending.id, f.actor, {
    digest: f.pending.digest,
    choice: 'complete'
  });
  await f.restart();
  const resumed = await f.resume();
  appendEvents.mockClear();
  await recordSessionDecisions({ appendEvents }, (await f.runs.getRun(f.runId))!, resumed.agent);
  expect(appendEvents).toHaveBeenCalledWith({ tenantId: f.actor.tenantId }, f.sessionId, [
    expect.objectContaining({ type: 'decision.recorded', itemId: `decision:${f.pending.id}` })
  ]);
  expect(f.model.calls).toBe(1);
  await resumed.dispose();
});
