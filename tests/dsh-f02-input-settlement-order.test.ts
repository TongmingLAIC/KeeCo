/**
 * F02.3/F02.4: settlement ordering on the REAL bridge path. WRITTEN,
 * NOT RUN — the unified verification phase executes these.
 *
 * What this proves through the real AgentRunOrchestrator over the fixture
 * MemoryRunLedger:
 * - The ledger writeback arms ONLY after the run's first input actually
 *   reached the agent: the quiescence of a never-fed agent is not a terminal
 *   projection, and a fresh run stays unarmed until its first deliver().
 * - A settlement that throws retries with bounded backoff and finally
 *   succeeds; an exhausted retry records the failure instead of swallowing
 *   it (no empty catch anywhere on this path).
 * - A successful settlement releases the run — which stops its lease
 *   renewal (proved by the ledger refusing to renew the released fence).
 * - Claim-time reconcile: an input persisted before the claim is
 *   delivered by the claim itself and arms settlement — an input the agent
 *   consumed is never stranded behind a missing terminal projection.
 */
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { ExecutionCapacity } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { HarnessGeneration, SessionClaimInput } from '@keeco/harness';
import { AgentRunOrchestrator, HarnessBootstrap } from '@keeco/execution-plane';
import type { RunSettlementCallback } from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  delay,
  until
} from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'f02s-model' };

describe('F02.3 — settlement arms after the first delivered input, retries bounded, and releases', () => {
  // P06: one physical stored log — the claim-time reconcile and every
  // deliver() commit their accept transaction into the SAME array the
  // persistence backend stats and reads back.
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'f02s-owner' });
  const completionFailures = new Map<string, string>();
  const capacity = new ExecutionCapacity(4);
  const orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    executionSlots: capacity,
    completionGuard: async (runId) => completionFailures.get(runId)
  });
  const backends: MemorySessionPersistence[] = [];
  let _generation!: HarnessGeneration;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-f02s',
    conversationId: 'conv-f02s',
    runId: `run-f02s${suffix}`,
    runtimeSessionId: `sess-f02s${suffix}`,
    publicationId: 'pub-f02s',
    generationId: 'gen-f02s',
    createdAt: new Date().toISOString()
  });

  /** Bounded poll until the ledger refuses to renew this fence (release done). */
  const untilFenceReleased = async (runId: string, runtimeSessionId: string, fence: string) => {
    for (let i = 0; i < 400; i++) {
      const renewed = await ledger.renewWriter({ runId, runtimeSessionId, writerFence: fence });
      if (!renewed) return;
      await delay(5);
    }
    throw new Error('fence was never released');
  };

  beforeAll(async () => {
    _generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-f02s',
      ownerId: 'f02s-owner',
      entries: [{ id: 'e-f02s-persist', name: 'f02s-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'f02s-memory-persistence',
            createMemoryPersistencePlugin('f02s-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'F02.3 gated fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterAll(async () => {
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it.each(['observe', 'deliver'])(
    'releases an unwatched writer after a failed %s',
    async (stage) => {
      const ownership = ownershipFor(stage);
      ledger.seedRun(ownership.runId);
      const start = { ownership, agentOptions: AGENT_OPTIONS, resume: false };
      const settle = vi.fn(async () => {});
      const error = new Error('temporary storage failure');
      const calls = client.calls.length;
      const slots = capacity.inFlight;
      if (stage === 'observe') {
        const read = vi
          .spyOn(ledger, 'loadRunInputs')
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(error);
        try {
          await expect(orchestrator.selectOrCreate(start, settle)).rejects.toBe(error);
        } finally {
          read.mockRestore();
        }
      } else {
        await orchestrator.selectOrCreate(start, settle);
        const record = vi.spyOn(ledger, 'recordRunInput').mockRejectedValueOnce(error);
        try {
          await expect(orchestrator.deliver(ownership.runId, 'initial', 'work')).rejects.toBe(
            error
          );
        } finally {
          record.mockRestore();
        }
      }
      const previous = (await ledger.resolveRunForSession(ownership.runtimeSessionId))!;
      expect(await ledger.renewWriter(previous)).toBe(false);
      expect(orchestrator.bridgedRunIds()).not.toContain(ownership.runId);
      expect(capacity.inFlight).toBe(slots);
      expect(settle).not.toHaveBeenCalled();
      await orchestrator.selectOrCreate(start, settle);
      await orchestrator.deliver(ownership.runId, 'initial', 'work');
      await until(() => client.inFlight);
      client.release();
      await until(() => !orchestrator.bridgedRunIds().includes(ownership.runId));
      expect(client.calls).toHaveLength(calls + 1);
      expect(settle).toHaveBeenCalledOnce();
    }
  );

  it('does not project model-only completion as a confirmed external execution', async () => {
    const ownership = ownershipFor('external');
    ledger.seedRun(ownership.runId);
    completionFailures.set(ownership.runId, 'external_agent_result_unconfirmed');
    let failure: string | undefined;
    let settled = false;
    const selection = await orchestrator.selectOrCreate(
      { ownership, agentOptions: AGENT_OPTIONS, resume: false },
      async (_runId, context) => {
        failure = context.controlFailure;
        settled = true;
      }
    );
    if (selection.path !== 'bridge') throw new Error('expected bridge');
    await orchestrator.deliver(ownership.runId, 'external-input', 'Delegate the task');
    await until(() => client.inFlight);
    client.release();
    await selection.run.whenIdle();
    await until(() => settled);
    expect(failure).toBe('external_agent_result_unconfirmed');
  });

  it('attaches a late settlement observer to an existing loop and releases its writer', async () => {
    const ownership = {
      ...ownershipFor('late'),
      runId: newEntityId(),
      runtimeSessionId: newEntityId()
    };
    ledger.seedRun(ownership.runId);
    const input = { ownership, agentOptions: AGENT_OPTIONS, resume: false };
    const selected = await orchestrator.selectOrCreate(input);
    if (selected.path !== 'bridge') throw new Error('expected bridge');
    const calls = client.calls.length;
    await orchestrator.deliver(ownership.runId, newEntityId(), 'finish this input');
    await until(() => client.inFlight);
    client.release();
    await selected.run.whenIdle();
    let settled = 0;
    const existing = await orchestrator.selectOrCreate(input, async () => {
      settled++;
    });
    expect(existing.path).toBe('bridge');
    await until(() => settled === 1);
    await untilFenceReleased(
      ownership.runId,
      ownership.runtimeSessionId,
      selected.run.ownership.writerFence
    );
    expect(client.calls).toHaveLength(calls + 1);
    expect(orchestrator.bridgedRunIds()).not.toContain(ownership.runId);
  });

  it('never settles a run that received no input; the first delivery settles it under the immutable fence and releases the hold', async () => {
    const ownership = ownershipFor('a');
    ledger.seedRun('run-f02sa');
    let settled = 0;
    const fences: string[] = [];
    const onSettled: RunSettlementCallback = async (runId, context) => {
      expect(runId).toBe('run-f02sa');
      settled += 1;
      fences.push(context.writerFence);
    };
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        agentOptions: AGENT_OPTIONS,
        resume: false
      },
      onSettled
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F02.3: expected the bridge path');
    const run = selection.run;
    const f1 = run.ownership.writerFence;
    // The fresh agent is idle from birth — and that quiescence settles
    // NOTHING: the watcher is not armed before a delivered input exists.
    await delay(300);
    expect(settled).toBe(0);
    expect(orchestrator.settlementDiagnostics().size).toBe(0);
    // The first real input arms the watcher and drives the turn.
    expect(await orchestrator.deliver('run-f02sa', 'input-a1', 'Run the settlement turn')).toBe(
      true
    );
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    await until(() => settled === 1, 200);
    expect(settled).toBe(1);
    expect(fences[0]).toBe(f1);
    expect(orchestrator.settlementDiagnostics().size).toBe(0);
    // Success released the run, which STOPPED its lease renewal: the ledger
    // refuses to renew the settled holder's fence from here on.
    await untilFenceReleased('run-f02sa', 'sess-f02sa', f1);
    expect(orchestrator.bridgedRunIds()).not.toContain('run-f02sa');
  });

  it('a settlement that throws twice retries with backoff, succeeds on the third attempt, and clears the failure record', async () => {
    const ownership = ownershipFor('b');
    ledger.seedRun('run-f02sb');
    let attempts = 0;
    const fences: string[] = [];
    const flaky: RunSettlementCallback = async (_runId, context) => {
      attempts += 1;
      fences.push(context.writerFence);
      if (attempts < 3) throw new Error('settlement write failed (fixture)');
    };
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        agentOptions: AGENT_OPTIONS,
        resume: false
      },
      flaky
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F02.3: expected the bridge path');
    const run = selection.run;
    const f1 = run.ownership.writerFence;
    expect(await orchestrator.deliver('run-f02sb', 'input-b1', 'Flaky settlement turn')).toBe(true);
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    // Attempt 0 throws immediately, attempts 1 and 2 land after the bounded
    // backoff (~500ms + ~1000ms) — the run is never settled by a swallow.
    await until(() => attempts >= 3 && !orchestrator.bridgedRunIds().includes('run-f02sb'), 600);
    expect(attempts).toBe(3);
    expect(new Set(fences).size).toBe(1);
    expect(fences[0]).toBe(f1);
    expect(orchestrator.settlementDiagnostics().size).toBe(0);
    await untilFenceReleased('run-f02sb', 'sess-f02sb', f1);
  });

  it('an exhausted settlement records the failure instead of swallowing it — the run stays bridged for the operator', async () => {
    const ownership = ownershipFor('c');
    ledger.seedRun('run-f02sc');
    let attempts = 0;
    const alwaysFails: RunSettlementCallback = async () => {
      attempts += 1;
      throw new Error('settlement always fails (fixture)');
    };
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        agentOptions: AGENT_OPTIONS,
        resume: false
      },
      alwaysFails
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F02.3: expected the bridge path');
    const run = selection.run;
    expect(await orchestrator.deliver('run-f02sc', 'input-c1', 'Doomed settlement turn')).toBe(
      true
    );
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    // Five attempts across the full backoff ladder (~7.5s), then the record.
    await until(() => orchestrator.settlementDiagnostics().has('run-f02sc'), 2200);
    const record = orchestrator.settlementDiagnostics().get('run-f02sc');
    expect(record?.attempts).toBe(5);
    expect(record?.error).toContain('settlement always fails');
    expect(attempts).toBe(5);
    // The failed settlement never released the run — it stays visibly
    // bridged instead of quietly leaking an unwatched agent.
    expect(orchestrator.bridgedRunIds()).toContain('run-f02sc');
  });

  it('claim-time reconcile: an input persisted before the claim is delivered by the claim and arms settlement (F02.4)', async () => {
    const ownership = ownershipFor('d');
    ledger.seedRun('run-f02sd');
    // An input recorded durably but never delivered — submitted before a
    // crash, or while no bridge held the run.
    await ledger.recordRunInput({
      runId: 'run-f02sd',
      inputId: 'input-d1',
      content: 'persisted before claim'
    });
    let settled = 0;
    let settledFence = '';
    const onSettled: RunSettlementCallback = async (_runId, context) => {
      settled += 1;
      settledFence = context.writerFence;
    };
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        agentOptions: AGENT_OPTIONS,
        resume: false
      },
      onSettled
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F02.4: expected the bridge path');
    const run = selection.run;
    // The claim itself reconciled the stranded input through the FULL P06
    // handoff — the accept transaction committed the user/message event (the
    // session's first-input receipt). Processing awaits a completed durable turn.
    expect(ledger.inputState('run-f02sd', 'input-d1')).toEqual({
      created: true,
      accepted: true,
      processed: false
    });
    // The reconciled input drove the turn (and only one turn).
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    expect(client.calls[client.calls.length - 1]).toBeDefined();
    expect(JSON.stringify(client.calls[client.calls.length - 1]!.transcript)).toContain(
      'persisted before claim'
    );
    // Because the claim handed pending input to the live loop, the watcher was armed by selectOrCreate — the terminal
    // projection fired without any later deliver() call.
    await until(() => settled === 1, 200);
    expect(settled).toBe(1);
    expect(settledFence).toBe(run.ownership.writerFence);
    // NB: the orchestrator is FILE-scoped and the previous test's run-f02sc
    // DELIBERATELY retains its unresolved settlement-failure record (its own
    // asserts pin that). The global map size is therefore not this test's
    // fact — THIS run must simply carry no entry of its own.
    expect(orchestrator.settlementDiagnostics().has('run-f02sd')).toBe(false);
    // Release follows the settled projection (converge asks → dispose the
    // loop), so the bridged entry drops a beat AFTER the callback returns —
    // bounded poll, the same idiom as F02.2's removal check, not an instant
    // snapshot racing the settle() continuation.
    await until(() => !orchestrator.bridgedRunIds().includes('run-f02sd'), 2000);
    expect(orchestrator.bridgedRunIds()).not.toContain('run-f02sd');
  });
});
