/**
 * P06 (dev-plan §P06; verification S01): the durable input handoff on the
 * REAL loop path. WRITTEN, NOT RUN — the unified verification phase
 * executes these.
 *
 * What this proves through the real AgentRunOrchestrator → AgentRunBridge →
 * AgentLoop over the fixture ledger + REAL memory persistence backend (one
 * shared physical stored log, exactly as PgRunLedgerPort and
 * SqlSessionPersistence share agent_session_logs):
 * - S01(a) — an input persisted before the claim is reconciled BY the claim
 *   through the full handoff (accept transaction → live-log adoption →
 *   inbox splice → fenced receipt): exactly one Session input event exists
 *   for the inputId, and the run settles under the claim-time fence.
 * - S01(b) — the crash-after-commit window (accept durable, receipt never
 *   landed): the residue stays accepted-but-unprocessed, and the SECOND
 *   holder's claim converges — replay verdict, stored-event identity check,
 *   one wake, exactly one user event, settlement only under the new fence.
 * - Steering variant 1 — a concurrent fenced writer commits at the stored
 *   tail while the accept awaits (session-seq-stale): the bounded retry
 *   re-flushes the live suffix first (a never-materialized assistant is
 *   dropped — seal-and-recover), accepts after it, adopts the stored event,
 *   and drives exactly one more model turn.
 * - Steering variant 2 — completed-turn flush invalidates the waiting
 *   accept's CAS; its bounded retry accepts and runs exactly once.
 * - F01.4 — a durable mapping with no stored log retries CREATE and
 *   converges (never dead-locks on registry.resume).
 * - adoptPersistedEvent contract — seed semantics: contiguous-next-seq only,
 *   gap/duplicate/envelope refusals, and NO session/event publication.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { SessionId } from '@keeco/harness/runtime/session';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { HarnessGeneration, SessionClaimInput } from '@keeco/harness';
import { AgentRunOrchestrator, HarnessBootstrap } from '@keeco/execution-plane';
import type { RunSettlementCallback } from '@keeco/execution-plane';
import { approveFixtureTools } from './helpers/fixture-tool-approval.js';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  fixtureUserEvent,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'p06-model' };

type StoredEvent = { type?: string; data?: { source?: { inputId?: string } } };

describe('P06 — input handoff on the single loop path (reconcile, residue, steering)', () => {
  // ONE physical stored log: the ledger's accept transaction and the
  // persistence backend's stat/read/append share this table, exactly as
  // PgRunLedgerPort and SqlSessionPersistence share agent_session_logs.
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p06-owner' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  const backends: MemorySessionPersistence[] = [];
  let generation!: HarnessGeneration;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-p06',
    conversationId: 'conv-p06',
    runId: `run-p06${suffix}`,
    runtimeSessionId: `sess-p06${suffix}`,
    publicationId: 'pub-p06',
    generationId: 'gen-p06',
    createdAt: new Date().toISOString()
  });

  const storedEvents = (suffix: string): readonly StoredEvent[] =>
    (table.peek(`sess-p06${suffix}`) ?? []) as readonly StoredEvent[];

  const userEventsFor = (suffix: string, inputId: string): readonly StoredEvent[] =>
    storedEvents(suffix).filter(
      (event) => event.type === 'user/message' && event.data?.source?.inputId === inputId
    );

  beforeAll(async () => {
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p06',
      ownerId: 'p06-owner',
      entries: [{ id: 'e-p06-persist', name: 'p06-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'p06-memory-persistence',
            createMemoryPersistencePlugin('p06-memory-persistence', backends, table)
          ]
        ])
      )
    });
    approveFixtureTools(generation.internalContext(), 'boundary_probe');
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'P06 gated fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterEach(async () => {
    // This fixture owns runs without the production settlement callback.
    // Keep durable receipts, but release live loops and capacity per case.
    for (const runId of orchestrator.bridgedRunIds()) await orchestrator.release(runId);
  });

  afterAll(async () => {
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it.each(['before', 'during'] as const)(
    'applies input arriving %s a tool once, before the next inference',
    async (timing) => {
      const suffix = `immediate-${timing}`;
      const runId = `run-p06${suffix}`;
      let releaseTool: (() => void) | undefined;
      const toolStarts: boolean[] = [];
      const generate = client.generate.bind(client);
      vi.spyOn(client, 'generate').mockImplementationOnce(async (request) => {
        const result = await generate(request);
        return {
          ...result,
          toolCalls: [{ id: `boundary-call-${timing}`, name: 'boundary_probe', arguments: '{}' }]
        };
      });
      const tools = generation.internalContext().get('tools') as ToolRuntime;
      const unregister = tools.register({
        name: 'boundary_probe',
        description: 'Read context at tool start',
        sideEffect: 'idempotent',
        parameters: { type: 'object', additionalProperties: false },
        output: { schema: { type: 'null' }, render: () => [] },
        execute: async (_args, exec) => {
          toolStarts.push(
            JSON.stringify(exec.agent!.session.snapshotEvents()).includes('补充时间要求')
          );
          if (timing === 'during')
            await new Promise<void>((resolve) => {
              releaseTool = resolve;
            });
          return null;
        }
      });
      ledger.seedRun(runId);
      const baseline = client.calls.length;
      const selection = await orchestrator.selectOrCreate({
        ownership: ownershipFor(suffix),
        agentOptions: AGENT_OPTIONS,
        resume: false
      });
      if (selection.path !== 'bridge') throw new Error('expected bridge');
      await orchestrator.deliver(runId, 'initial', 'first request');
      await until(() => client.inFlight);
      if (timing === 'during') {
        client.release();
        await until(() => releaseTool !== undefined || client.calls.length > baseline + 1);
      }
      await orchestrator.deliver(runId, 'immediate', '补充时间要求', 'steer');
      await orchestrator.deliver(runId, 'immediate', '补充时间要求', 'steer');
      expect(selection.run.agent.inbox.nextStep).toHaveLength(0);
      expect(userEventsFor(suffix, 'immediate')).toHaveLength(0);
      expect(selection.run.agent.inbox.nextTurn).toHaveLength(0);
      if (releaseTool) releaseTool();
      else client.release();
      await until(() => client.calls.length === baseline + 2);
      client.release();
      await selection.run.whenIdle();
      unregister();
      vi.restoreAllMocks();
      expect(toolStarts).toEqual(timing === 'before' ? [] : [false]);
      const call = (await ledger.loadCorrelations(runId, [`tool:boundary-call-${timing}`]))[0];
      if (timing === 'before') {
        expect(call).toMatchObject({
          intent: { notDispatched: true },
          receipt: {
            outcome: 'failed',
            result: { error: { info: { code: 'TOOL_INPUT_CHANGED' } } }
          }
        });
      } else expect(call?.receipt?.outcome).toBe('succeeded');
      expect(client.calls.at(-1)?.transcript.slice(-2)).toMatchObject([
        { role: 'tool', toolCallId: `boundary-call-${timing}` },
        { role: 'user', content: '补充时间要求' }
      ]);
      expect(storedEvents(suffix).filter((event) => event.type === 'turn/start')).toHaveLength(1);
      expect(userEventsFor(suffix, 'immediate')).toHaveLength(1);
      expect(ledger.inputState(runId, 'immediate').processed).toBe(true);
    }
  );

  it('serializes duplicate concurrent deliveries before adopting the durable event and wakes once', async () => {
    ledger.seedRun('run-p06concurrent');
    const baseline = client.calls.length;
    const selected = await orchestrator.selectOrCreate({
      ownership: ownershipFor('concurrent'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selected.path).toBe('bridge');
    if (selected.path !== 'bridge') throw new Error('Expected bridge');
    expect(
      await Promise.all(
        Array.from({ length: 8 }, () =>
          orchestrator.deliver('run-p06concurrent', 'initial', 'same durable input')
        )
      )
    ).toEqual(Array(8).fill(true));
    await until(() => client.inFlight);
    client.release();
    await selected.run.whenIdle();
    expect(userEventsFor('concurrent', 'initial')).toHaveLength(1);
    expect(client.calls).toHaveLength(baseline + 1);
  });

  it('does not create a model step or context entry when no later tool starts', async () => {
    ledger.seedRun('run-p06no-tool');
    const baseline = client.calls.length;
    const selected = await orchestrator.selectOrCreate({
      ownership: ownershipFor('no-tool'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    if (selected.path !== 'bridge') throw new Error('expected bridge');
    await orchestrator.deliver('run-p06no-tool', 'initial', 'finish normally');
    await until(() => client.inFlight);
    await orchestrator.deliver('run-p06no-tool', 'pending', '仅在工具开始时加入', 'steer');
    expect(userEventsFor('no-tool', 'pending')).toHaveLength(0);
    client.release();
    await selected.run.whenIdle();
    expect(client.calls).toHaveLength(baseline + 1);
    expect(userEventsFor('no-tool', 'pending')).toHaveLength(0);
    expect(
      (await ledger.loadRunInputs('run-p06no-tool')).find((input) => input.inputId === 'pending')
    ).toMatchObject({ deliveryBoundary: 'tool' });
  });

  it('S01(a): an input persisted before the claim is reconciled by the claim — one Session input event, settlement under the claim fence', async () => {
    ledger.seedRun('run-p06a');
    await ledger.recordRunInput({
      runId: 'run-p06a',
      inputId: 'in-a1',
      content: 'stranded before claim'
    });
    let settled = 0;
    const fences: string[] = [];
    const onSettled: RunSettlementCallback = async (_runId, context) => {
      settled += 1;
      fences.push(context.writerFence);
    };
    const selection = await orchestrator.selectOrCreate(
      { ownership: ownershipFor('a'), agentOptions: AGENT_OPTIONS, resume: false },
      onSettled
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('P06: expected the bridge path');
    const run = selection.run;
    // The claim-time reconcile ran the FULL handoff inside start(): the
    // accept transaction committed the user/message event (the session's
    // first-input receipt) and the fenced processing receipt landed.
    expect(ledger.inputState('run-p06a', 'in-a1')).toEqual({
      created: true,
      accepted: true,
      processed: false
    });
    // The persisted-session cursor sync ran between the commit and the
    // adoption (the backend observed the externally committed count).
    expect(backends[0]!.externalObservations.some((o) => o.startsWith('sess-p06a:'))).toBe(true);
    // The reconciled input drove exactly one turn…
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    expect(JSON.stringify(client.calls[client.calls.length - 1]!.transcript)).toContain(
      'stranded before claim'
    );
    // …and exactly ONE Session input event exists for the inputId.
    expect(userEventsFor('a', 'in-a1').length).toBe(1);
    // A processed input existed at claim time, so the watcher was armed by
    // selectOrCreate itself — the terminal projection fired with the
    // holder's immutable claim-time fence.
    await until(() => settled === 1, 200);
    expect(settled).toBe(1);
    expect(fences[0]).toBe(run.ownership.writerFence);
  });

  it('S01(b): completion confirmation lost after durable turn end; next holder confirms without another model call', async () => {
    ledger.seedRun('run-p06b');
    const callsAtStart = client.calls.length;
    const selection1 = await orchestrator.selectOrCreate({
      ownership: ownershipFor('b'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    if (selection1.path !== 'bridge') throw new Error('expected bridge');
    const run1 = selection1.run;
    ledger.failAcknowledgeOnce.add('in-b1');
    await orchestrator.deliver('run-p06b', 'in-b1', 'residue turn');
    await until(() => client.inFlight);
    client.release();
    await expect(run1.whenIdle()).rejects.toThrow(/simulated crash after commit/);
    await orchestrator.release('run-p06b');
    expect(ledger.inputState('run-p06b', 'in-b1').processed).toBe(false);
    let settled = 0;
    const selection2 = await orchestrator.selectOrCreate(
      { ownership: ownershipFor('b'), agentOptions: AGENT_OPTIONS, resume: true },
      async () => {
        settled++;
      }
    );
    if (selection2.path !== 'bridge') throw new Error('expected bridge');
    await selection2.run.whenIdle();
    await until(() => settled === 1);
    expect(client.calls.length).toBe(callsAtStart + 1);
    expect(ledger.inputState('run-p06b', 'in-b1').processed).toBe(true);
    expect(userEventsFor('b', 'in-b1')).toHaveLength(1);
  });

  it('steering 1: a concurrent fenced writer steals the stored tail — bounded retry re-flushes, seals-and-recovers, and steers exactly one new turn', async () => {
    ledger.seedRun('run-p06c');
    // File-scoped client: this test's two turns (turn 1 + the steered turn)
    // count RELATIVE to the baseline — earlier tests already logged calls.
    const callsAtStart = client.calls.length;
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('c'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('P06: expected the bridge path');
    const run = selection.run;
    // Turn 1 gated at the model: its events stay live/buffered while the
    // next input's accept transaction is held open inside the ledger.
    expect(await orchestrator.deliver('run-p06c', 'in-s0', 'first turn')).toBe(true);
    await until(() => client.inFlight);
    const releaseAccept = ledger.armAcceptGate('in-s1', 'inject-foreign');
    const steered = orchestrator.deliver('run-p06c', 'in-s1', 'steer me');
    // The response may arrive while acceptance waits; the loop now holds
    // its durable closers until the input's reserved sequence is adopted.
    client.release();
    // The gate opens: a concurrent fenced writer commits a foreign
    // user/message at the stored tail — the CAS refuses session-seq-stale
    // with the fresh count, and the bounded retry converges.
    releaseAccept();
    expect(await steered).toBe(true);
    // Turn 2 is gated at the model; before releasing it, the STORED log is
    // frozen exactly as the seal-and-recover contract leaves it.
    await until(() => client.calls.length === callsAtStart + 2);
    // The foreign writer's event IS in the stored log…
    expect(userEventsFor('c', 'foreign-in-s1').length).toBe(1);
    expect(ledger.events).toContain('input:foreign:in-s1');
    // …exactly one user event exists for the steered inputId (after the
    // foreign tail — the retry accepted past it)…
    const steeredEvents = userEventsFor('c', 'in-s1');
    expect(steeredEvents.length).toBe(1);
    const foreignAt = storedEvents('c').findIndex(
      (event) => event.data?.source?.inputId === 'foreign-in-s1'
    );
    const steeredAt = storedEvents('c').findIndex(
      (event) => event.data?.source?.inputId === 'in-s1'
    );
    expect(foreignAt).toBeGreaterThanOrEqual(0);
    expect(steeredAt).toBeGreaterThan(foreignAt);
    // The pre-dispatch durable flush now adopts the authoritative foreign
    // tail. Stored and live identities must agree before the new effect.
    const liveEvents = run.agent.session.snapshotEvents() as readonly StoredEvent[];
    expect(liveEvents[foreignAt]?.data?.source?.inputId).toBe('foreign-in-s1');
    expect(storedEvents('c')[foreignAt]!.type).toBe('user/message');
    client.release();
    await run.whenIdle();
    expect(client.calls.length).toBe(callsAtStart + 2);
    expect(JSON.stringify(client.calls[callsAtStart + 1]!.transcript)).toContain('steer me');
    expect(ledger.inputState('run-p06c', 'in-s1')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
  });

  it('steering 2: response completion and a pending accept converge without losing or duplicating input', async () => {
    ledger.seedRun('run-p06d');
    const callsAtStart = client.calls.length;
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('d'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    if (selection.path !== 'bridge') throw new Error('expected bridge');
    const run = selection.run;
    await orchestrator.deliver('run-p06d', 'in-s0', 'first turn');
    await until(() => client.inFlight);
    const releaseAccept = ledger.armAcceptGate('in-s2', 'plain');
    const steered = orchestrator.deliver('run-p06d', 'in-s2', 'second turn');
    client.release();
    releaseAccept();
    expect(await steered).toBe(true);
    expect(ledger.inputState('run-p06d', 'in-s2')).toEqual({
      created: true,
      accepted: true,
      processed: false
    });
    await until(() => client.calls.length === callsAtStart + 2);
    client.release();
    await run.whenIdle();
    expect(ledger.inputState('run-p06d', 'in-s2').processed).toBe(true);
    expect(userEventsFor('d', 'in-s2')).toHaveLength(1);
    expect(ledger.events.filter((event) => event === 'input:accepted:in-s2')).toHaveLength(1);
    expect(client.calls.length).toBe(callsAtStart + 2);
  });

  it('F01.4: a durable mapping with no stored log retries CREATE and converges (the crash window never dead-locks)', async () => {
    ledger.seedRun('run-p06e');
    // A mapping row survived a crash between the claim and the loop's first
    // persisted event: no stored session log exists. The crashed holder is
    // GONE — its writer released — but the mapping row itself survives
    // releaseWriter (the durable fact C10.14 decides on).
    const manual = await ledger.claimWriter(ownershipFor('e'));
    expect(manual.claimed).toBe(true);
    await ledger.releaseWriter({
      runId: 'run-p06e',
      runtimeSessionId: 'sess-p06e',
      writerFence: manual.fence
    });
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('e'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('P06: expected the bridge path');
    const run = selection.run;
    expect(backends[0]!.rows.has('sess-p06e')).toBe(true);
    expect(await orchestrator.deliver('run-p06e', 'in-e1', 'create-window turn')).toBe(true);
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    expect(ledger.inputState('run-p06e', 'in-e1')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
    expect(userEventsFor('e', 'in-e1').length).toBe(1);
  });

  it('adoptPersistedEvent: contiguous-next-seq only, no publication — and the stored-cursor observation is loud beyond the tail', async () => {
    ledger.seedRun('run-p06f');
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('f'),
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('P06: expected the bridge path');
    const run = selection.run;
    const session = run.agent.session;
    const published: string[] = [];
    const detach = generation
      .internalContext()
      .on('session/event', (session: { id: unknown }, event: SessionEvent) => {
        if (String(session.id) === 'sess-p06f') published.push(String(event.type));
      });
    try {
      const next = session.seq;
      const event = fixtureUserEvent(next, 'in-adopt', 'adopt me');
      // Seed semantics: adoption validates the envelope + strict contiguity
      // (the next seq ONLY) and NEVER publishes on session/event.
      expect(session.adoptPersistedEvent(event).seq).toBe(next);
      expect(session.seq).toBe(next + 1);
      expect(published).toEqual([]);
      // Mirror the accept commit the production path always pairs with the
      // adoption, so the stored tail keeps agreeing with the live log.
      table.peek('sess-p06f')!.push(event);
      // A gap seq refuses loudly…
      expect(() =>
        session.adoptPersistedEvent(fixtureUserEvent(session.seq + 1, 'in-adopt2', 'gap'))
      ).toThrow(/does not continue this log/);
      // …so does a duplicate seq…
      expect(() =>
        session.adoptPersistedEvent(fixtureUserEvent(session.seq - 1, 'in-adopt3', 'dup'))
      ).toThrow(/does not continue this log/);
      // …and a foreign envelope key never enters the log.
      expect(() =>
        session.adoptPersistedEvent({
          type: 'user/message',
          seq: session.seq,
          time: Date.now(),
          data: { id: 'msg-x', role: 'user', content: [{ type: 'text', text: 'x' }] },
          surfaceOp: 'append',
          extra: 1
        } as unknown as SessionEvent)
      ).toThrow(/invalid event envelope/);
    } finally {
      detach();
    }
    // The backend's stored-cursor observation contract: a count beyond the
    // stored tail is a loud divergence, never a silent skip.
    const storedCount = table.peek('sess-p06f')!.length;
    expect(() =>
      backends[0]!.observeExternalAppend(SessionId('sess-p06f'), storedCount + 999)
    ).toThrow(/holds/);
  });
});
