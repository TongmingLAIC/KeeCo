import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import {
  AgentRunBridge,
  AgentRunOrchestrator,
  HarnessBootstrap,
  recordSessionDecisions
} from '@keeco/execution-plane';
import type { RunSettlementCallback } from '@keeco/execution-plane';
import { createUserMessage, HarnessError, ToolCallId } from '@keeco/harness/runtime/types';
import {
  decisionRequestDigest,
  foldInputProcessing,
  HOST_INTERRUPTED,
  reviewToolExecution,
  SessionDecisionStore,
  TOOL_EXECUTION_DECISION,
  type DecisionBinding,
  type GenerationSpec,
  type SessionOwnershipRecord
} from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import { nativeToolRecoveryPlan } from '../packages/execution-plane/src/harness/native-tool-recovery.js';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence
} from '@keeco/plugin-platform';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  GatedGovernedClient,
  MemorySessionHandle,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until,
  delay
} from './fixtures/dsh-run-path/helpers.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

async function loopFixture(
  callback?: RunSettlementCallback,
  spec: Pick<GenerationSpec, 'decision'> = {}
) {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const backends: MemorySessionPersistence[] = [];
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'audit' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  const runId = newEntityId(),
    runtimeSessionId = newEntityId(),
    publicationId = newEntityId();
  ledger.seedRun(runId);
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: 'audit',
    publicationId,
    spec,
    entries: [{ id: 'persist', name: 'audit-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        ['audit-persistence', createMemoryPersistencePlugin('audit-persistence', backends, table)]
      ])
    )
  });
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'isolated audit model' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
      return bound ? invocationFor(bound, input.callId) : null;
    }
  });
  const selected = await orchestrator.selectOrCreate(
    {
      ownership: {
        tenantId: newEntityId(),
        conversationId: newEntityId(),
        runId,
        runtimeSessionId,
        publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'audit' },
      resume: false
    },
    callback
  );
  if (selected.path !== 'bridge') throw Error('bridge required');
  return {
    ledger,
    client,
    orchestrator,
    runId,
    generation,
    backends,
    run: selected.run,
    close: async () => {
      client.release();
      await orchestrator.dispose();
      await bootstrap.close();
    }
  };
}

async function withLocalRun(
  test: (world: {
    store: SqliteRunStore;
    ledger: ReturnType<typeof localRunLedger>;
    runId: string;
    tenantId: string;
    claim: () => Promise<SessionOwnershipRecord>;
  }) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-state-audit-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  try {
    const store = await SqliteRunStore.open(db);
    await db.query(
      'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)'
    );
    const runId = newEntityId(),
      runtimeSessionId = newEntityId(),
      tenantId = newEntityId();
    const submitted = await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId,
      workspaceId: newEntityId(),
      authority: 'local',
      idempotencyKey: 'isolated-audit',
      idempotencyDigest: 'isolated-audit',
      prompt: 'work',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date()
    });
    expect(submitted.outcome).toBe('created');
    const ledger = localRunLedger(db);
    const record = {
      tenantId,
      conversationId: newEntityId(),
      runId,
      runtimeSessionId,
      publicationId: newEntityId(),
      generationId: newEntityId(),
      createdAt: new Date().toISOString()
    };
    const claim = async () => {
      expect((await ledger.claimQueuedRun(record)).claimed).toBe(true);
      return (await ledger.resolveRunForSession(runtimeSessionId))!;
    };
    await test({ store, ledger, runId, tenantId, claim });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it('unknown side effect with a durable receipt never settles as success: the run fails as unknown_side_effect', () =>
  withLocalRun(async ({ store, ledger, runId, tenantId, claim }) => {
    const ownership = await claim();
    for (const outcome of ['succeeded', 'external-unknown'] as const) {
      const callId = newEntityId(),
        attemptId = newEntityId();
      const intent = {
        arguments: {},
        schemaDigest: 'sha256:' + 'a'.repeat(64),
        sideEffect: 'external-unknown' as const,
        executionPin: { capability: 'audit.effect' }
      };
      expect(
        (
          await ledger.beginDispatch({
            ownership,
            callId,
            attemptId,
            providerOrTool: 'audit.effect',
            kind: 'tool',
            intent
          })
        ).state
      ).toBe('new');
      await ledger.recordReceipt(
        {
          runId,
          callId,
          attemptId,
          providerOrTool: 'audit.effect',
          kind: 'tool',
          writerFence: ownership.writerFence,
          intent
        },
        {
          outcome,
          result: { text: outcome },
          ...(outcome === 'external-unknown'
            ? { reason: 'effect may have happened; outcome unconfirmed' }
            : {})
        }
      );
    }
    const verdict = await ledger.settleBridgedRun(runId, {
      output: null,
      writerFence: ownership.writerFence
    });
    expect(verdict).toEqual({ settled: true, outcome: 'failed' });
    expect(await store.getRun(runId)).toMatchObject({
      status: 'failed',
      failure: { code: 'unknown_side_effect' }
    });
    expect(await store.getSessionItemRun(newEntityId(), runId)).toBeNull();
    expect(await store.getSessionItemRun(tenantId, runId)).toMatchObject({
      id: runId,
      status: 'failed',
      failure: { code: 'unknown_side_effect' },
      input: {},
      binding: { graph: false, agent: null }
    });
    expect(
      (await ledger.loadCorrelations(runId)).filter(
        (c) => c.receipt?.outcome === 'external-unknown'
      )
    ).toHaveLength(1);
  }));

it.each([
  ['checked in the workspace afterwards', { within: true, check: true }, 'succeeded'],
  ['never checked', { within: true, check: false }, 'failed'],
  ['able to reach outside the workspace', { within: false, check: true }, 'failed']
])('settles a run whose interrupted command was %s as %s', (_name, { within, check }, outcome) =>
  withLocalRun(async ({ ledger, runId, claim }) => {
    const intent = (confined: boolean) => ({
      arguments: {},
      schemaDigest: 'sha256:' + 'a'.repeat(64),
      sideEffect: 'external-unknown' as const,
      executionPin: { capability: 'audit.effect' },
      ...(confined ? { withinWorkspace: true as const } : {})
    });
    const call = (ownership: SessionOwnershipRecord, name: string, confined: boolean) => ({
      ownership,
      callId: `tool:${name}`,
      attemptId: `tool:${runId}:${name}`,
      providerOrTool: 'audit.effect',
      kind: 'tool' as const,
      intent: intent(confined)
    });
    const dead = await claim();
    await ledger.beginDispatch(call(dead, 'cut', within));
    await ledger.releaseWriter(dead);
    const live = await claim();
    await ledger.settleInterruptedCalls(
      live,
      new Map([['tool:cut', { outcome: 'external-unknown', reason: HOST_INTERRUPTED }]])
    );
    const later = call(live, 'later', check);
    await ledger.beginDispatch(later);
    await ledger.recordReceipt(
      { ...later, runId, writerFence: live.writerFence },
      { outcome: 'succeeded', result: { text: 'done' } }
    );
    expect(
      await ledger.settleBridgedRun(runId, { output: null, writerFence: live.writerFence })
    ).toEqual({ settled: true, outcome });
  })
);

it('gives calls of a dead holder one final receipt and never touches the live holder', () =>
  withLocalRun(async ({ store, ledger, runId, claim }) => {
    const dead = await claim();
    const begin = (ownership: SessionOwnershipRecord, name: string) =>
      ledger.beginDispatch({
        ownership,
        callId: `tool:${name}`,
        attemptId: `tool:${runId}:${name}`,
        providerOrTool: name,
        kind: 'tool',
        intent: {
          arguments: {},
          schemaDigest: 'sha256:' + 'a'.repeat(64),
          sideEffect: 'external-unknown',
          executionPin: { capability: 'audit.effect' }
        }
      });
    for (const name of ['read', 'send']) expect((await begin(dead, name)).state).toBe('new');
    await ledger.releaseWriter(dead);
    const live = await claim();
    expect((await begin(live, 'current')).state).toBe('new');
    const settle = (ownership: SessionOwnershipRecord, reason: string) =>
      ledger.settleInterruptedCalls(
        ownership,
        new Map([
          ['tool:read', { outcome: 'cancelled', reason }],
          ['tool:send', { outcome: 'external-unknown', reason }],
          ['tool:current', { outcome: 'cancelled', reason }]
        ])
      );
    await expect(settle(dead, 'fenced out')).rejects.toThrow('late write refused');
    await settle(live, 'first');
    await settle(live, 'second');
    await expect(
      ledger.settleInterruptedCalls(live, new Map([['tool:send', { outcome: 'succeeded' }]]))
    ).rejects.toThrow('interrupted_call_outcome_invalid');
    const calls = await ledger.loadCorrelations(runId);
    expect(
      calls.map((call) => [
        call.callId,
        call.dispatchState,
        call.receipt?.reason,
        call.runtimeCallId
      ])
    ).toEqual([
      ['tool:read', 'completed', 'first', 'read'],
      ['tool:send', 'external-unknown', 'first', 'send'],
      ['tool:current', 'in-flight', undefined, undefined]
    ]);
    expect((await begin(live, 'send')).state).toBe('external-unknown');
    await ledger.settleBridgedRun(runId, { output: null, writerFence: live.writerFence });
    expect((await store.getRun(runId))?.status).toBe('running');
  }));

it('reports the model failure and retains the accepted input without a processing receipt', async () => {
  const settled = vi.fn(async () => {});
  const h = await loopFixture(settled);
  try {
    const inputId = newEntityId();
    const generate = vi
      .spyOn(h.client, 'generate')
      .mockRejectedValue(new Error('provider unavailable'));
    await h.orchestrator.deliver(h.runId, inputId, 'one request');
    await until(() => h.orchestrator.bridgedRunIds().length === 0);
    expect(settled).toHaveBeenCalledWith(
      h.runId,
      expect.objectContaining({
        controlFailure: expect.stringContaining('provider unavailable')
      })
    );
    const [input] = await h.ledger.loadRunInputs(h.runId);
    expect(input).toMatchObject({ inputId, sessionEventSeq: expect.any(Number) });
    expect(input?.processedAt).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
  } finally {
    await h.close();
  }
});

it('retries a transient input acknowledgement without another model call or redelivery', async () => {
  let settlements = 0;
  const h = await loopFixture(async () => {
    settlements++;
  });
  try {
    const inputId = newEntityId();
    h.ledger.failAcknowledgeOnce.add(inputId);
    await h.orchestrator.deliver(h.runId, inputId, 'one request');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settlements).toBe(1);
    expect(h.client.calls).toHaveLength(1);
    expect((await h.ledger.loadRunInputs(h.runId))[0]?.processedAt).toBeTruthy();
    expect(h.orchestrator.settlementDiagnostics().size).toBe(0);
    expect(await h.ledger.renewWriter(h.run.ownership)).toBe(false);
    expect(await h.orchestrator.deliver(h.runId, inputId, 'one request')).toBe(false);
  } finally {
    await h.close();
  }
});

it('a followup completed during settlement retry must receive its processing acknowledgement', async () => {
  let attempts = 0,
    settled = false;
  const h: Awaited<ReturnType<typeof loopFixture>> = await loopFixture(async (runId) => {
    attempts++;
    if (attempts === 1) throw Error('one transient settlement write failure');
    const inputs = await h.ledger.loadRunInputs(runId);
    // Same prerequisite as both production settleBridgedRun implementations.
    // Fixture records processedAt after validating the stored turn proof;
    // its public records do not expose the SQL processed_event_seq column.
    if (inputs.some((row) => !row.processedAt)) throw Error('input-pending');
    settled = true;
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => attempts === 1);
    const second = newEntityId();
    await h.orchestrator.deliver(h.runId, second, 'second');
    await until(() => h.client.inFlight);
    h.client.release();
    // Deliberately do not call BridgedAgentRun.whenIdle ourselves: doing so
    // would repair the missing acknowledgement and mask the production race.
    await h.run.agent.whenIdle();
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settled).toBe(true);
    expect(attempts).toBe(2);
    expect(h.client.calls).toHaveLength(2);
    expect(foldInputProcessing(h.run.agent.session.workingEvents()).completed.has(second)).toBe(
      true
    );
    expect((await h.ledger.loadRunInputs(h.runId)).every((row) => row.processedAt)).toBe(true);
    expect(await h.ledger.renewWriter(h.run.ownership)).toBe(false);
  } finally {
    await h.close();
  }
});

it('cancellation routed through another owner must eventually abort the held native call', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-cancel-owner-audit-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  const bootstrap = new HarnessBootstrap({
    role: 'worker',
    ownerId: 'holder',
    sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
  });
  const ledger = localRunLedger(db);
  const owner = new AgentRunOrchestrator({ bootstrap, ledger });
  const other = new AgentRunOrchestrator({ bootstrap, ledger });
  const client = new GatedGovernedClient([]);
  try {
    const store = await SqliteRunStore.open(db);
    await db.query(
      'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)'
    );
    const runId = newEntityId(),
      runtimeSessionId = newEntityId(),
      tenantId = newEntityId(),
      publicationId = newEntityId();
    const generation = await bootstrap.mount({
      role: 'worker',
      ownerId: 'holder',
      publicationId,
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'isolated cancellable request' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
    expect(
      (
        await store.submitRun({
          runId,
          taskId: newEntityId(),
          tenantId,
          workspaceId: newEntityId(),
          authority: 'local',
          idempotencyKey: 'cancel-audit',
          idempotencyDigest: 'cancel-audit',
          prompt: 'work',
          tools: [],
          budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
          binding: null,
          principal: null,
          history: null,
          now: new Date()
        })
      ).outcome
    ).toBe('created');
    const selected = await owner.selectOrCreate(
      {
        ownership: {
          tenantId,
          conversationId: newEntityId(),
          runId,
          runtimeSessionId,
          publicationId,
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'governed', model: 'audit' },
        resume: false,
        leaseMs: 600
      },
      async (id, context) => {
        const result = await ledger.settleBridgedRun(id, {
          output: null,
          writerFence: context.writerFence
        });
        if (!result.settled && result.blocked !== 'run-not-running') throw Error(result.blocked);
      }
    );
    if (selected.path !== 'bridge') throw Error('bridge required');
    await owner.deliver(runId, newEntityId(), 'work');
    await until(() => client.inFlight);
    expect((await store.cancelRun(runId, new Date())).outcome).toBe('canceled');
    expect(await other.cancelBridgedRun(runId)).toBe(false);
    await delay(850); // More than a complete lease and four renewal intervals.
    const aborted = client.calls[0]?.signal?.aborted;
    expect(selected.run.holdState?.().lost).toBeNull();
    expect(await ledger.renewWriter(selected.run.ownership)).toBe(true);
    expect(aborted).toBe(true);
    expect(await owner.deliver(runId, newEntityId(), 'must not start')).toBe(false);
    client.release();
    await selected.run.whenIdle();
    expect(client.calls).toHaveLength(1);
    const correlations = await ledger.loadCorrelations(runId);
    expect(correlations).toHaveLength(1);
    expect(correlations[0]?.receipt?.outcome).toBe('cancelled');
    expect((await store.getRun(runId))?.status).toBe('canceled');
    expect(await ledger.claimQueuedRun(selected.run.ownership)).toMatchObject({
      claimed: false,
      reason: 'terminal'
    });
    expect(
      await ledger.settleBridgedRun(runId, {
        output: null,
        writerFence: selected.run.ownership.writerFence
      })
    ).toMatchObject({ settled: false, blocked: 'run-not-running' });
    await until(() => owner.bridgedRunIds().length === 0);
    expect(await ledger.renewWriter(selected.run.ownership)).toBe(false);
  } finally {
    client.release();
    await owner.dispose();
    await other.dispose();
    await bootstrap.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  {
    kind: 'a failure the tool reported itself',
    fail: () => new Error('model fixture-image not found'),
    callState: 'completed',
    callOutcome: 'failed',
    status: 'succeeded',
    failure: undefined
  },
  {
    kind: 'a declared unknown effect',
    fail: () => new HarnessError('connection lost after effect', 'EXTERNAL_UNKNOWN'),
    callState: 'external-unknown',
    callOutcome: 'external-unknown',
    status: 'failed',
    failure: 'unknown_side_effect'
  }
])(
  'settles a bridged run once after $kind, without waiting or retrying',
  async ({ fail, callState, callOutcome, status, failure }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-outcome-audit-'));
    const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
    const bootstrap = new HarnessBootstrap({
      role: 'worker',
      ownerId: 'holder',
      sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
    });
    const ledger = localRunLedger(db);
    const owner = new AgentRunOrchestrator({ bootstrap, ledger });
    const client = new GatedGovernedClient([]);
    try {
      const store = await SqliteRunStore.open(db);
      await db.query(
        'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)'
      );
      const runId = newEntityId(),
        runtimeSessionId = newEntityId(),
        tenantId = newEntityId(),
        publicationId = newEntityId();
      const generation = await bootstrap.mount({
        role: 'worker',
        ownerId: 'holder',
        publicationId,
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      });
      bootstrap.registerGovernedRoutes({
        routes: { governed: { name: 'isolated effect request' } },
        clientFor: () => client,
        resolveInvocation: async (input) => {
          const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
          return bound ? invocationFor(bound, input.callId) : null;
        }
      });
      expect(
        (
          await store.submitRun({
            runId,
            taskId: newEntityId(),
            tenantId,
            workspaceId: newEntityId(),
            authority: 'local',
            idempotencyKey: 'outcome-audit',
            idempotencyDigest: 'outcome-audit',
            prompt: 'work',
            tools: [],
            budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
            binding: null,
            principal: null,
            history: null,
            now: new Date()
          })
        ).outcome
      ).toBe('created');
      const callId = newEntityId();
      const model = vi.spyOn(client, 'generate').mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: callId, name: 'test.effect', arguments: '{}' }]
      });
      let effects = 0;
      const context = generation.internalContext();
      context.provide('approval', {
        check: async (execution) =>
          execution.name === 'test.effect'
            ? { kind: 'allow' as const }
            : { kind: 'deny' as const, reason: 'outside outcome fixture grant' },
        request: async () => {
          throw new Error('No approval interaction expected');
        }
      });
      context.tools.register({
        name: 'test.effect',
        description: 'Test effect',
        sideEffect: 'external-unknown',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { type: 'null' }, render: () => [] },
        execute: async () => {
          effects++;
          throw fail();
        }
      });
      const verdicts: Awaited<ReturnType<ReturnType<typeof localRunLedger>['settleBridgedRun']>>[] =
        [];
      const settled = vi.fn(async (id: string, held: { writerFence: string }) => {
        const result = await ledger.settleBridgedRun(id, {
          output: null,
          failureCode: 'bridge_settled_failed',
          writerFence: held.writerFence
        });
        verdicts.push(result);
        if (!result.settled && result.blocked !== 'run-not-running') throw Error(result.blocked);
      });
      const selected = await owner.selectOrCreate(
        {
          ownership: {
            tenantId,
            conversationId: newEntityId(),
            runId,
            runtimeSessionId,
            publicationId,
            generationId: generation.id,
            createdAt: new Date().toISOString()
          },
          agentOptions: { provider: 'governed', model: 'audit' },
          resume: false
        },
        settled
      );
      if (selected.path !== 'bridge') throw Error('bridge required');
      await owner.deliver(runId, newEntityId(), 'perform an effect');
      await until(() => client.inFlight);
      client.release();
      await selected.run.whenIdle();
      await until(() => owner.bridgedRunIds().length === 0, 3000);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(verdicts).toEqual([{ settled: true, outcome: status }]);
      expect(await store.getRun(runId)).toMatchObject(
        failure ? { status, failure: { code: failure } } : { status }
      );
      expect(
        (await ledger.loadCorrelations(runId)).find((row) => row.providerOrTool === 'test.effect')
      ).toMatchObject({ dispatchState: callState, receipt: { outcome: callOutcome } });
      expect(effects).toBe(1);
      expect(model).toHaveBeenCalledTimes(2); // The tool request, then the final answer.
      expect(owner.settlementDiagnostics().size).toBe(0);
      expect(await ledger.renewWriter(selected.run.ownership)).toBe(false);
    } finally {
      client.release();
      await owner.dispose();
      await bootstrap.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('latches followup at the final turn microtask and whenIdle follows the next turn exactly once', async () => {
  const h = await loopFixture();
  let inserted = false;
  const detach = h.generation.internalContext().on('session/event', (session, event) => {
    if (session !== h.run.agent.session || event.type !== 'turn/end' || inserted) return;
    inserted = true;
    // turn() has checked the empty inbox by the time this runs, but kick()
    // has not resumed its await or published idle yet.
    queueMicrotask(() =>
      h.run.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'follow up at convergence' }]
        })
      )
    );
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    let idle = false;
    const done = h.run.whenIdle().then(() => {
      idle = true;
    });
    h.client.release();
    await until(() => h.client.calls.length === 2);
    expect(idle).toBe(false);
    h.client.release();
    await done;
    expect(h.run.agent.inbox.nextTurn).toHaveLength(0);
    expect(h.run.agent.inbox.nextStep).toHaveLength(0);
    expect(h.client.calls).toHaveLength(2);
    expect(h.run.agent.session.workingEvents().filter((e) => e.type === 'turn/end')).toHaveLength(
      2
    );
  } finally {
    detach();
    await h.close();
  }
});

it('serializes concurrent duplicate deliveries and never starts a second call for the same input', async () => {
  const h = await loopFixture();
  const ack = vi.spyOn(h.ledger, 'acknowledgeInputProcessed').mockResolvedValueOnce(false);
  try {
    const input = newEntityId();
    expect(
      await Promise.all(
        Array.from({ length: 6 }, () => h.orchestrator.deliver(h.runId, input, 'once'))
      )
    ).toEqual(Array(6).fill(true));
    await until(() => h.client.inFlight);
    h.client.release();
    await h.run.whenIdle();
    expect(await h.orchestrator.deliver(h.runId, input, 'once')).toBe(true);
    await h.run.whenIdle();
    expect(h.client.calls).toHaveLength(1);
    expect(ack).toHaveBeenCalledTimes(2);
    expect(await h.ledger.loadRunInputs(h.runId)).toMatchObject([
      { inputId: input, processedAt: expect.any(String) }
    ]);
  } finally {
    ack.mockRestore();
    await h.close();
  }
});

it('refuses a new delivery queued behind a successful final commit', async () => {
  let complete!: () => void;
  let entered = false;
  const commit = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const h = await loopFixture(async () => {
    entered = true;
    await commit;
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => entered);
    const extra = h.orchestrator.deliver(h.runId, newEntityId(), 'too late');
    complete();
    expect(await extra).toBe(false);
    await until(() => h.orchestrator.bridgedRunIds().length === 0);
    expect(h.client.calls).toHaveLength(1);
    expect(await h.ledger.loadRunInputs(h.runId)).toHaveLength(1);
  } finally {
    complete();
    await h.close();
  }
});

it('cancels an old settlement retry before resuming the same run under a new fence', async () => {
  let oldAttempts = 0,
    newSettlements = 0;
  const h = await loopFixture(async () => {
    oldAttempts++;
    throw Error('transient commit failure');
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => oldAttempts === 1);
    await h.orchestrator.release(h.runId);
    const resumed = await h.orchestrator.selectOrCreate(
      {
        ownership: h.run.ownership,
        agentOptions: { provider: 'governed', model: 'audit' },
        resume: true
      },
      async () => {
        newSettlements++;
      }
    );
    if (resumed.path !== 'bridge') throw Error('bridge required');
    expect(resumed.run.ownership.writerFence).not.toBe(h.run.ownership.writerFence);
    await until(() => h.orchestrator.bridgedRunIds().length === 0);
    await delay(650);
    expect(oldAttempts).toBe(1);
    expect(newSettlements).toBe(1);
    expect(h.client.calls).toHaveLength(1);
  } finally {
    await h.close();
  }
});

it('automatically recovers exhausted acknowledgement retries without redelivery or execution', async () => {
  let settlements = 0;
  const h = await loopFixture(async () => {
    settlements++;
  });
  const ack = vi.spyOn(h.ledger, 'acknowledgeInputProcessed');
  try {
    ack.mockRejectedValue(new Error('storage temporarily unavailable'));
    const inputId = newEntityId();
    await h.orchestrator.deliver(h.runId, inputId, 'once');
    await until(() => h.client.inFlight);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.client.release();
    await h.run.agent.whenIdle();
    await vi.advanceTimersByTimeAsync(8000);
    expect(h.orchestrator.settlementDiagnostics().get(h.runId)?.attempts).toBe(5);
    expect(settlements).toBe(0);
    ack.mockRestore();
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.orchestrator.bridgedRunIds()).toHaveLength(0);
    expect(settlements).toBe(1);
    expect(h.client.calls).toHaveLength(1);
    expect(h.orchestrator.settlementDiagnostics().size).toBe(0);
  } finally {
    ack.mockRestore();
    vi.useRealTimers();
    await h.close();
  }
});

it('retries the actual session flush before confirming inputs or settling', async () => {
  let settlements = 0;
  const h = await loopFixture(async () => {
    settlements++;
  });
  const flush = vi.spyOn(h.generation.internalContext().sessions, 'flush');
  let ended = false;
  let before = 0;
  const detach = h.generation.internalContext().on('session/event', (session, event) => {
    if (session !== h.run.agent.session || event.type !== 'turn/end' || ended) return;
    ended = true;
    before = flush.mock.calls.length;
    h.backends[0]!.failFlushFor.add(h.run.ownership.runtimeSessionId);
  });
  try {
    const input = newEntityId();
    await h.orchestrator.deliver(h.runId, input, 'persist this completion');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => ended && flush.mock.calls.length > before);
    expect(settlements).toBe(0);
    expect((await h.ledger.loadRunInputs(h.runId))[0]?.processedAt).toBeUndefined();
    h.backends[0]!.failFlushFor.clear();
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settlements).toBe(1);
    expect((await h.ledger.loadRunInputs(h.runId))[0]?.processedAt).toBeTruthy();
    expect(h.client.calls).toHaveLength(1);
  } finally {
    h.backends[0]!.failFlushFor.clear();
    detach();
    flush.mockRestore();
    await h.close();
  }
});

it('confirms a model receipt that a brief storage outage delayed', async () => {
  const settled = vi.fn(async () => {});
  const h = await loopFixture(settled);
  vi.spyOn(h.ledger, 'recordReceipt').mockRejectedValueOnce(
    Object.assign(new Error('sqlite_request_deadline'), { code: 'sqlite_request_deadline' })
  );
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'one request');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settled).toHaveBeenCalledOnce();
    expect(h.client.calls).toHaveLength(1);
    expect(h.ledger.correlationsOf(h.runId)).toMatchObject([
      { dispatchState: 'completed', receipt: { outcome: 'succeeded' } }
    ]);
  } finally {
    await h.close();
  }
});

it('hands a run to recovery when its model receipt cannot be written', async () => {
  const settled = vi.fn(async () => {});
  const h = await loopFixture(settled);
  vi.spyOn(h.ledger, 'recordReceipt').mockRejectedValue(new Error('storage unavailable'));
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'one request');
    await until(() => h.client.inFlight);
    h.client.release();
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settled).not.toHaveBeenCalled();
    expect(h.client.calls).toHaveLength(1);
    expect(h.run.holdState?.()).toMatchObject({
      lost: { reason: 'commit-unconfirmed' },
      lateWrites: [{ cause: expect.stringContaining('storage unavailable') }]
    });
    expect(await h.ledger.renewWriter(h.run.ownership)).toBe(false);
  } finally {
    await h.close();
  }
});

it('releases the writer without a receipt when model entry committed but was not acknowledged', async () => {
  const settled = vi.fn(async () => {});
  const h = await loopFixture(settled);
  const enter = h.ledger.enterModelDispatch.bind(h.ledger);
  vi.spyOn(h.ledger, 'enterModelDispatch').mockImplementationOnce(async (input) => {
    if (!(await enter(input))) return false;
    throw new Error('entry acknowledgement lost');
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'one request');
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settled).not.toHaveBeenCalled();
    expect(h.client.calls).toHaveLength(0);
    const calls = h.ledger.correlationsOf(h.runId);
    expect(calls).toMatchObject([{ modelInput: { entry: { phase: 'entered' } } }]);
    expect(calls[0]?.receipt).toBeUndefined();
    expect(await h.ledger.renewWriter(h.run.ownership)).toBe(false);
  } finally {
    await h.close();
  }
});

it('records a failed receipt when the ledger refuses to let a prepared model call start', async () => {
  const settled = vi.fn(async () => {});
  const h = await loopFixture(settled);
  vi.spyOn(h.ledger, 'enterModelDispatch').mockResolvedValue(false);
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'one request');
    await until(() => h.orchestrator.bridgedRunIds().length === 0, 3000);
    expect(settled).toHaveBeenCalledOnce();
    expect(h.client.calls).toHaveLength(0);
    expect(h.ledger.correlationsOf(h.runId)).toMatchObject([
      { dispatchState: 'completed', receipt: { outcome: 'failed' } }
    ]);
  } finally {
    await h.close();
  }
});

it.each(['recovers', 'never closes'] as const)(
  'frees the execution slot when closing the session log %s',
  async (mode) => {
    const h = await loopFixture(async () => {});
    try {
      await h.orchestrator.deliver(h.runId, newEntityId(), 'one request');
      await until(() => h.client.inFlight);
      const close = vi.spyOn(MemorySessionHandle.prototype, 'close');
      if (mode === 'recovers') close.mockRejectedValueOnce(new Error('log busy'));
      else close.mockRejectedValue(new Error('log busy'));
      h.client.release();
      await until(() => close.mock.calls.length > 0);
      expect(h.orchestrator.bridgedRunIds()).toEqual([h.runId]);
      await until(() => h.orchestrator.bridgedRunIds().length === 0, 6000);
      expect(close).toHaveBeenCalledTimes(mode === 'recovers' ? 2 : 5);
      expect(h.orchestrator.settlementDiagnostics().get(h.runId)?.attempts).toBe(
        mode === 'recovers' ? 0 : 5
      );
    } finally {
      vi.restoreAllMocks();
      await h.close();
    }
  },
  10_000
);

it('cancellation clears a latched followup instead of restarting it during drain', async () => {
  const h = await loopFixture();
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    await h.orchestrator.deliver(h.runId, newEntityId(), 'queued followup');
    const cancellation = h.orchestrator.cancelBridgedRun(h.runId);
    expect(h.client.calls[0]?.signal?.aborted).toBe(true);
    h.client.release();
    expect(await cancellation).toBe(true);
    expect(h.client.calls).toHaveLength(1);
    expect(h.run.agent.inbox.nextTurn).toHaveLength(0);
    expect(h.orchestrator.bridgedRunIds()).toHaveLength(0);
  } finally {
    await h.close();
  }
});

it('cancellation during a real tool call preserves its late receipt and never repeats the effect on replay', async () => {
  const h = await loopFixture();
  const callId = newEntityId();
  const model = vi.spyOn(h.client, 'generate').mockResolvedValueOnce({
    content: '',
    toolCalls: [{ id: callId, name: 'test.effect', arguments: '{}' }]
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signal: AbortSignal | undefined;
  let effects = 0;
  const ctx = h.generation.internalContext();
  ctx.provide('approval', {
    check: async (execution) =>
      execution.name === 'test.effect'
        ? { kind: 'allow' as const }
        : { kind: 'deny' as const, reason: 'outside cancellation fixture grant' },
    request: async () => {
      throw new Error('No approval interaction expected');
    }
  });
  ctx.tools.register({
    name: 'test.effect',
    description: 'Test effect',
    sideEffect: 'external-unknown',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'null' }, render: () => [] },
    execute: async (_args, context) => {
      effects++;
      signal = context.signal;
      await gate;
      // The cancellation arrives after the external effect, before its
      // confirmation. The tool cannot truthfully assert success or rollback.
      throw Error('external side effect state unknown');
    }
  });
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'perform an effect');
    await until(() => effects === 1);
    h.ledger.seedRun(h.runId, { status: 'canceled' });
    await until(() => signal?.aborted === true, 2500);
    expect(h.run.holdState?.().lost).toBeNull();
    release();
    await h.run.whenIdle();
    const receipt = (await h.ledger.loadCorrelations(h.runId)).find(
      (row) => row.providerOrTool === 'test.effect'
    );
    expect(receipt?.callId).toBe(`tool:${callId}`);
    expect(receipt?.dispatchState).toBe('external-unknown');
    expect(receipt?.receipt?.outcome).toBe('external-unknown');
    for (let replay = 0; replay < 3; replay++) {
      const result = await h.generation.internalContext().tools.execute({
        callId: ToolCallId(callId),
        name: 'test.effect',
        arguments: {},
        agent: h.run.agent,
        signal: new AbortController().signal
      });
      expect(result.isError).toBe(true);
    }
    expect(effects).toBe(1);
    expect(model).toHaveBeenCalledTimes(1);
    expect(await h.ledger.claimQueuedRun(h.run.ownership)).toMatchObject({
      claimed: false,
      reason: 'terminal'
    });
  } finally {
    release();
    model.mockRestore();
    await h.close();
  }
});

async function historicalDecision(agent: Agent, id: string, point: string) {
  const store = new SessionDecisionStore(agent.ctx, agent.session);
  const tool = point === TOOL_EXECUTION_DECISION;
  const binding: DecisionBinding = {
    point: { id: point, version: '1', choices: tool ? ['allow', 'ask', 'deny'] : ['continue'] },
    policy: {
      provider: { id: 'archived', version: '1' },
      version: '1',
      mode: 'enforce',
      timeoutMs: 1000
    }
  };
  const request = {
    point,
    occurrence: tool ? `tool:${id}:1:archived` : id,
    turn: 1,
    step: 1,
    state: { facts: {} },
    candidates: binding.point.choices
  };
  await store.bind([binding]);
  await store.request({
    id,
    binding,
    request,
    providerKind: tool ? 'llm' : 'human',
    requestedAt: new Date().toISOString(),
    digest: decisionRequestDigest(request, binding)
  });
  return store;
}

it.each(['waiting', 'failed', 'continued', 'untracked', 'queued', 'pending', 'answered'])(
  'refuses a %s historical wait without replaying the model',
  async (state) => {
    const h = await loopFixture(undefined, { decision: false });
    try {
      expect(h.run.agent.ctx.get('decision')).toBeUndefined();
      const inputId = ['untracked', 'queued', 'answered'].includes(state)
        ? undefined
        : newEntityId();
      if (inputId) await h.orchestrator.deliver(h.runId, inputId, 'one request');
      else
        h.run.agent.followup(
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'one request' }]
          })
        );
      await until(() => h.client.inFlight);
      const id = newEntityId();
      const interrupted = state === 'pending' || state === 'answered';
      if (interrupted) {
        const store = await historicalDecision(h.run.agent, id, 'archived');
        await store.resolve(id, {
          status: 'pending',
          reason: 'confirmation',
          expiresAt: new Date(Date.now() + 60000).toISOString()
        });
        if (state === 'answered')
          await store.resolve(id, { status: 'resolved', choice: 'continue' });
      }
      h.client.release();
      await h.run.agent.whenIdle();
      if (state === 'queued') {
        h.run.agent.send(
          createUserMessage({
            source: { kind: 'decision', decisionId: id },
            content: [{ type: 'text', text: 'continue' }]
          }),
          'next-step',
          false
        );
      }
      await h.orchestrator.release(h.runId);
      const log = h.ledger.sessionTable.peek(h.run.ownership.runtimeSessionId)!;
      if (state !== 'queued') {
        const end = log.pop();
        if (end?.type !== 'turn/end') throw Error('turn end required');
        const { turn } = end.data;
        if (!interrupted)
          log.push(
            state === 'failed' || state === 'continued'
              ? {
                  ...end,
                  type: 'decision/settled',
                  data: { turn, id, outcome: state === 'failed' ? 'error' : 'continued' }
                }
              : { ...end, data: { turn, reason: { kind: 'waiting-decision', decisionId: id } } }
          );
      }
      expect(foldInputProcessing(log).unresolved.size).toBe(inputId ? 1 : 0);
      const fail = vi.fn(async () => true);
      Object.assign(h.ledger, { failUnrecoverableRun: fail });
      await expect(
        h.orchestrator.selectOrCreate({
          ownership: h.run.ownership,
          agentOptions: { provider: 'governed', model: 'audit' },
          resume: true
        })
      ).rejects.toThrow('重新发起');
      expect(fail).toHaveBeenCalledWith(
        expect.objectContaining({ runId: h.runId }),
        expect.stringContaining('重新发起')
      );
      if (inputId) expect(h.ledger.inputState(h.runId, inputId).processed).toBe(false);
      expect(h.client.calls).toHaveLength(1);
    } finally {
      await h.close();
    }
  }
);

it('projects a prior tool review without reusing it as approval when decisions are disabled', async () => {
  const h = await loopFixture(undefined, { decision: false });
  try {
    const id = newEntityId();
    const store = await historicalDecision(h.run.agent, id, TOOL_EXECUTION_DECISION);
    await store.resolve(id, { status: 'resolved', choice: 'allow' });
    await store.applied(id, 'allow', h.run.agent.session.seq - 1);
    await h.orchestrator.release(h.runId);
    const selected = await h.orchestrator.selectOrCreate({
      ownership: h.run.ownership,
      agentOptions: { provider: 'governed', model: 'audit' },
      resume: true
    });
    if (selected.path !== 'bridge') throw Error('bridge required');
    const agent = selected.run.agent;
    const seq = agent.session.seq;
    const appendEvents = vi.fn(async () => []);
    const sessionId = newEntityId();
    const tenantId = h.run.ownership.tenantId;
    await recordSessionDecisions(
      { appendEvents },
      {
        id: h.runId,
        tenantId,
        input: {
          prompt: 'one request',
          tools: [],
          sessionContext: {
            sessionId,
            policyRevision: 1,
            sourceInputSeq: 1,
            digest: 'test',
            sections: []
          }
        }
      },
      agent
    );
    expect(appendEvents).toHaveBeenCalledExactlyOnceWith({ tenantId }, sessionId, [
      expect.objectContaining({
        type: 'decision.recorded',
        payload: expect.objectContaining({
          decision: {
            id,
            point: TOOL_EXECUTION_DECISION,
            providerKind: 'llm',
            choice: 'allow',
            status: 'applied'
          }
        })
      })
    ]);
    await expect(
      reviewToolExecution(
        agent,
        { callId: id, authorityDigest: 'archived', approvalRevision: 1, facts: {} },
        new AbortController().signal
      )
    ).resolves.toMatchObject({ choice: 'ask' });
    expect(agent.session.seq).toBe(seq);
    expect(h.client.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
});

it('repeated disposal of an old handle cannot remove the resumed holder', async () => {
  const h = await loopFixture();
  try {
    await h.orchestrator.release(h.runId);
    const selected = await h.orchestrator.selectOrCreate({
      ownership: h.run.ownership,
      agentOptions: { provider: 'governed', model: 'audit' },
      resume: true
    });
    if (selected.path !== 'bridge') throw Error('bridge required');
    expect(selected.run.ownership.writerFence).not.toBe(h.run.ownership.writerFence);
    await h.run.dispose();
    expect(await h.orchestrator.deliver(h.runId, newEntityId(), 'resume once')).toBe(true);
    await until(() => h.client.inFlight);
    h.client.release();
    await selected.run.whenIdle();
    expect(h.client.calls).toHaveLength(1);
    expect(await h.ledger.renewWriter(selected.run.ownership)).toBe(true);
  } finally {
    await h.close();
  }
});

it('disposed cancellation never wakes preserved input after the active turn drains', async () => {
  const h = await loopFixture();
  try {
    await h.orchestrator.deliver(h.runId, newEntityId(), 'first');
    await until(() => h.client.inFlight);
    await h.orchestrator.deliver(h.runId, newEntityId(), 'preserve for later recovery');
    h.run.agent.cancel({ kind: 'disposed' }, { keepInbox: true });
    h.client.release();
    await until(() => h.client.calls.length > 1 || h.run.agent.status === 'idle');
    expect(h.client.calls).toHaveLength(1);
    expect(h.run.agent.status).toBe('idle');
    expect(h.run.agent.inbox.nextTurn).toHaveLength(1);
  } finally {
    await h.close();
  }
});

it('bridge disposal releases its writer, and stale handles never borrow a replacement fence', async () => {
  const h = await loopFixture();
  let bridge: AgentRunBridge | undefined;
  try {
    await h.orchestrator.release(h.runId);
    bridge = new AgentRunBridge(h.generation, h.ledger);
    const next = await bridge.start({
      ownership: h.run.ownership,
      agentOptions: { provider: 'governed', model: 'audit' },
      resume: true
    });
    expect(await bridge.deliver(h.run, newEntityId(), 'stale handle')).toBe('blocked-lost');
    expect(await h.ledger.loadRunInputs(h.runId)).toHaveLength(0);
    await bridge.dispose();
    expect(await h.ledger.renewWriter(next.ownership)).toBe(false);
    expect(h.client.calls).toHaveLength(0);
  } finally {
    await bridge?.dispose();
    await h.close();
  }
});

it.each(['claim', 'setup'] as const)(
  'bridge teardown waits for a pending %s and leaves no renewed writer',
  async (stage) => {
    const h = await loopFixture();
    let open!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let bridge: AgentRunBridge | undefined;
    const claim = h.ledger.claimQueuedRun.bind(h.ledger);
    const spy = vi.spyOn(h.ledger, 'claimQueuedRun');
    try {
      await h.orchestrator.release(h.runId);
      bridge = new AgentRunBridge(h.generation, h.ledger);
      if (stage === 'claim')
        spy.mockImplementationOnce(async (...args) => {
          entered();
          await gate;
          return claim(...args);
        });
      const start = bridge.start({
        ownership: h.run.ownership,
        agentOptions: { provider: 'governed', model: 'audit' },
        resume: true,
        leaseMs: 150,
        ...(stage === 'setup'
          ? {
              skills: {
                pinned: [{ skillId: newEntityId(), revisionId: newEntityId() }],
                load: async () => {
                  entered();
                  await gate;
                  return ['test skill'];
                }
              }
            }
          : {})
      });
      const result = start.then(
        () => undefined,
        (error) => error as Error
      );
      await reached;
      let closed = false;
      const stop = bridge.dispose().then(() => {
        closed = true;
      });
      await delay(50);
      expect(closed).toBe(false);
      open();
      expect((await result)?.message).toBe('run_bridge_closed');
      await stop;
      const mapping = await h.ledger.resolveRunForSession(h.run.ownership.runtimeSessionId);
      expect(await h.ledger.renewWriter(mapping!)).toBe(false);
      await expect(
        bridge.start({
          ownership: h.run.ownership,
          agentOptions: { provider: 'governed', model: 'audit' },
          resume: true
        })
      ).rejects.toThrow('run_bridge_closed');
      expect(h.client.calls).toHaveLength(0);
    } finally {
      open();
      spy.mockRestore();
      await bridge?.dispose();
      await h.close();
    }
  }
);

it('concurrent and repeated run disposal share a single writer release', async () => {
  const h = await loopFixture();
  const release = vi.spyOn(h.ledger, 'releaseWriter');
  try {
    await Promise.all([h.run.dispose(), h.run.dispose(), h.run.dispose()]);
    await h.run.dispose();
    expect(release).toHaveBeenCalledTimes(1);
    expect(await h.ledger.renewWriter(h.run.ownership)).toBe(false);
  } finally {
    release.mockRestore();
    await h.close();
  }
});

it('recovers a batch whose later call was aborted before dispatch and never reached the ledger', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-unstarted-audit-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  const bootstrap = new HarnessBootstrap({
    role: 'worker',
    ownerId: 'holder',
    sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
  });
  const ledger = localRunLedger(db);
  const owner = new AgentRunOrchestrator({ bootstrap, ledger });
  const client = new GatedGovernedClient([]);
  const firstId = newEntityId();
  const secondId = newEntityId();
  const model = vi.spyOn(client, 'generate').mockResolvedValueOnce({
    content: '',
    toolCalls: [
      { id: firstId, name: 'test.first', arguments: '{}' },
      { id: secondId, name: 'test.second', arguments: '{}' }
    ]
  });
  try {
    const store = await SqliteRunStore.open(db);
    await db.query(
      'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)'
    );
    const runId = newEntityId(),
      runtimeSessionId = newEntityId(),
      tenantId = newEntityId(),
      publicationId = newEntityId();
    const generation = await bootstrap.mount({
      role: 'worker',
      ownerId: 'holder',
      publicationId,
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'isolated unstarted request' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId,
      workspaceId: newEntityId(),
      authority: 'local',
      idempotencyKey: 'unstarted-audit',
      idempotencyDigest: 'unstarted-audit',
      prompt: 'work',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date()
    });
    const ctx = generation.internalContext();
    ctx.provide('approval', {
      check: async () => ({ kind: 'allow' as const }),
      request: async () => {
        throw new Error('No approval interaction expected');
      }
    });
    for (const name of ['test.first', 'test.second'])
      ctx.tools.register({
        name,
        description: 'Test read',
        sideEffect: 'none',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { type: 'null' }, render: () => [] },
        execute: async () => null
      });
    const selected = await owner.selectOrCreate({
      ownership: {
        tenantId,
        conversationId: newEntityId(),
        runId,
        runtimeSessionId,
        publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'audit' },
      resume: false
    });
    if (selected.path !== 'bridge') throw Error('bridge required');
    await owner.deliver(runId, newEntityId(), 'read two things');
    await until(() => client.inFlight);
    client.release();
    await selected.run.whenIdle();
    const events = selected.run.agent.session.workingEvents();
    const rows = await ledger.loadCorrelations(runId);
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const inputs = (await ledger.loadRunInputs(runId)).map(
      ({ processedAt: _at, ...input }) => input
    );
    expect(
      events.some((event) => event.type === 'tool/call' && event.data.callId === secondId)
    ).toBe(true);
    // The durable state a host disposal leaves behind: every call keeps its result,
    // the later one says its body never ran, no dispatch intent was written for it,
    // and the turn ends as a disposal rather than a completion.
    const lastResult = Math.max(
      ...[firstId, secondId].map((id) =>
        events.findIndex(
          (event) => event.type === 'tool/result' && event.data.message.source.callId === id
        )
      )
    );
    const batch = events.slice(0, lastResult + 1);
    const turn = batch.findLast((event) => event.type === 'step/start');
    if (turn?.type !== 'step/start') throw Error('step expected');
    const disposed = [
      ...batch.map((event) =>
        event.type === 'tool/result' && event.data.message.source.callId === secondId
          ? {
              ...event,
              data: {
                ...event.data,
                message: {
                  ...event.data.message,
                  isError: true,
                  content: [
                    { type: 'text' as const, text: 'Error: tool call aborted before dispatch' }
                  ]
                },
                error: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' }
              }
            }
          : event
      ),
      {
        type: 'step/end' as const,
        seq: batch.length,
        time: batch[batch.length - 1]!.time,
        data: { turn: turn.data.turn, step: turn.data.step }
      },
      {
        type: 'turn/end' as const,
        seq: batch.length + 1,
        time: batch[batch.length - 1]!.time,
        data: {
          turn: turn.data.turn,
          reason: { kind: 'aborted' as const, reason: { kind: 'disposed' as const } }
        }
      }
    ] as unknown as typeof events;
    // The disposal happened inside the batch: the later call has no dispatch intent,
    // and the loop never reached its next model request.
    const assistantSeq = events.find(
      (event) =>
        event.type === 'assistant/message' &&
        event.data.message.content.some(
          (block) => block.type === 'tool-call' && block.id === secondId
        )
    )?.seq;
    const withoutSecond = rows.filter(
      (row) =>
        row.callId !== `tool:${secondId}` &&
        !(
          row.kind === 'model' &&
          Number((row.modelInput?.request.boundary as { seq?: number } | undefined)?.seq) >=
            Number(assistantSeq)
        )
    );
    expect(foldInputProcessing(disposed).unresolved.size).toBe(inputs.length);
    const plan = nativeToolRecoveryPlan(ownership, disposed, inputs, withoutSecond, true);
    expect(plan).toBeDefined();
    // The aborted call already has a durable no-effect result: nothing is re-dispatched.
    expect(
      plan?.pending.some((item) => 'event' in item && item.event.data.callId === secondId)
    ).toBe(false);
    expect(plan?.restored.size).toBe(inputs.length);
  } finally {
    model.mockRestore();
    client.release();
    await owner.dispose();
    await bootstrap.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
