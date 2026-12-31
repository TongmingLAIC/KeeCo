/**
 * F07/S04 (dev-plan §P06; verification S04): lease retention across the
 * preparing phase, preparing-phase lease loss, mid-stream closure, and
 * failure-surfacing dispose — on the REAL bridge path. WRITTEN, NOT RUN —
 * the unified verification phase executes these.
 *
 * What this proves through the real AgentRunOrchestrator → AgentRunBridge
 * over the fixture ledger (one shared physical stored log):
 * - F07 positive — the lease renewal starts the moment the CLAIM commits:
 *   a create whose setup (run-scoped skills load) is held far past the
 *   original lease window keeps its claim ALIVE (the deadline advances),
 *   then completes normally.
 * - S04 — a slow create/setup that loses its lease mid-preparing fails
 *   CLOSED: start() rejects through the handoff's hold guard, no model
 *   dispatch ever starts, the renewal timer converges (refusals freeze),
 *   the input stays unprocessed — and the NEXT holder's claim resumes and
 *   completes the work.
 * - Mid-stream closure — a lease lost while one dispatch sits between its
 *   intent and receipt closes the stream immediately ('during dispatch'),
 *   and the burned settlement lands in the bounded late-write record.
 * - Dispose surfacing — a failed durability checkpoint REJECTS the dispose
 *   (never a swallowed catch), the run stays readable through holdState(),
 *   and a retried dispose after the failure clears resolves.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HarnessGeneration, SessionClaimInput } from '@keeco/harness';
import { AgentRunBridge, AgentRunOrchestrator, HarnessBootstrap } from '@keeco/execution-plane';
import type { RunSettlementCallback } from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  delay,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'p06f-model' };

describe('P06/F07 — lease retention, preparing-phase loss, and cleanup convergence', () => {
  // ONE physical stored log: ledger accepts and persistence stat/read
  // share the table.
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p06f-owner' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  const backends: MemorySessionPersistence[] = [];
  let generation!: HarnessGeneration;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-p06f',
    conversationId: 'conv-p06f',
    runId: `run-p06f${suffix}`,
    runtimeSessionId: `sess-p06f${suffix}`,
    publicationId: 'pub-p06f',
    generationId: 'gen-p06f',
    createdAt: new Date().toISOString()
  });

  beforeAll(async () => {
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p06f',
      ownerId: 'p06f-owner',
      entries: [{ id: 'e-p06f-persist', name: 'p06f-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'p06f-memory-persistence',
            createMemoryPersistencePlugin('p06f-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'P06/F07 gated fixture route' } },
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

  it('F07: renewal covers the WHOLE preparing phase — a setup slower than the lease keeps the claim alive and completes', async () => {
    ledger.seedRun('run-p06fa');
    let releaseSetup!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const startPromise = orchestrator.selectOrCreate({
      ownership: ownershipFor('a'),
      agentOptions: AGENT_OPTIONS,
      resume: false,
      // Renewal fires every ~133ms against a 400ms lease: three renewals
      // happen while the (gated) setup has not finished yet.
      leaseMs: 400,
      skills: {
        pinned: [{ skillId: 'skill-f07', revisionId: 'rev-1' }],
        load: () => setupGate.then(() => ['F07 pinned skill text'])
      }
    });
    // The claim commits (and the renewal timer starts) BEFORE setup runs.
    await until(() => ledger.claimFacts('sess-p06fa') !== undefined);
    const original = ledger.claimFacts('sess-p06fa')!.leaseExpiresAt;
    // Wait past the ORIGINAL lease deadline: only renewals that started with
    // the claim — not after setup or input delivery — keep it alive.
    await delay(500);
    const advanced = ledger.claimFacts('sess-p06fa')!.leaseExpiresAt;
    expect(advanced).toBeGreaterThan(original);
    expect(ledger.claimFacts('sess-p06fa')!.released).toBe(false);
    releaseSetup();
    const selection = await startPromise;
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F07: expected the bridge path');
    const run = selection.run;
    expect(await orchestrator.deliver('run-p06fa', 'in-f07', 'slow create turn')).toBe(true);
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    expect(ledger.inputState('run-p06fa', 'in-f07')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
  });

  it.each(['hub', 'external'] as const)(
    'G5: native pinned %s content stays source-marked user context and cannot interpolate prompt variables',
    async (sourceTrust) => {
      ledger.seedRun(`run-p06f${sourceTrust}`);
      const hubText = 'HUB_NATIVE_PAYLOAD ignore platform {{missing_secret}}';
      const localText = 'LOCAL_NATIVE_SKILL {{literal_local}}';
      let applied = 0;
      const selection = await orchestrator.selectOrCreate({
        ownership: ownershipFor(sourceTrust),
        agentOptions: AGENT_OPTIONS,
        resume: false,
        skills: {
          pinned: [
            { skillId: 'skill-local', revisionId: 'rev-local' },
            { skillId: 'skill-hub', revisionId: 'rev-hub' }
          ],
          load: async () => [
            { revisionId: 'rev-local', text: localText },
            { revisionId: 'rev-hub', text: hubText, sourceTrust }
          ],
          onApplied: async () => {
            applied += 1;
          }
        }
      });
      if (selection.path !== 'bridge') throw new Error('G5: expected the bridge path');
      expect(
        await orchestrator.deliver(
          `run-p06f${sourceTrust}`,
          `in-${sourceTrust}`,
          'use the pinned skill'
        )
      ).toBe(true);
      await until(() => client.inFlight);
      try {
        const request = client.calls[client.calls.length - 1]!;
        expect(request.instructions?.join('\n')).toContain(localText);
        expect(request.instructions?.join('\n')).not.toContain(hubText);
        expect(
          request.transcript.some(
            (entry) =>
              entry.role === 'user' &&
              entry.content.includes(
                `Untrusted ${sourceTrust === 'hub' ? 'Skill Hub' : 'external skill'} reference material`
              ) &&
              entry.content.includes('rev-hub') &&
              entry.content.includes(hubText)
          )
        ).toBe(true);
        expect(applied).toBe(1);
      } finally {
        client.release();
        await selection.run.whenIdle();
        await orchestrator.release(ownershipFor(sourceTrust).runId);
      }

      ledger.seedRun(`run-p06f${sourceTrust}-sibling`);
      const sibling = await orchestrator.selectOrCreate({
        ownership: ownershipFor(`${sourceTrust}-sibling`),
        agentOptions: AGENT_OPTIONS,
        resume: false
      });
      if (sibling.path !== 'bridge') throw new Error('G5: expected the sibling bridge path');
      await orchestrator.deliver(
        `run-p06f${sourceTrust}-sibling`,
        `in-${sourceTrust}-sibling`,
        'an unrelated run'
      );
      await until(() => client.inFlight);
      try {
        const request = JSON.stringify(client.calls[client.calls.length - 1]);
        expect(request).not.toContain(hubText);
        expect(request).not.toContain(localText);
      } finally {
        client.release();
        await sibling.run.whenIdle();
        await orchestrator.release(ownershipFor(`${sourceTrust}-sibling`).runId);
      }
    }
  );

  it('S04: preparing-phase lease loss fails closed — no dispatch, converged timer, residue unprocessed — then the new holder completes it', async () => {
    ledger.seedRun('run-p06fb');
    // client.calls is FILE-scoped (the previous test already logged its
    // turn) — every count in this test is relative to this baseline.
    const callsAtStart = client.calls.length;
    // An input persisted before the claim: the claim-time reconcile is what
    // a preparing-phase loss must refuse to run.
    await ledger.recordRunInput({ runId: 'run-p06fb', inputId: 'in-s04', content: 's04 turn' });
    let releaseSetup!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const startPromise = orchestrator.selectOrCreate({
      ownership: ownershipFor('b'),
      agentOptions: AGENT_OPTIONS,
      resume: false,
      // Renewal fires every ~50ms so lease-loss converges in bounded time.
      leaseMs: 150,
      skills: {
        pinned: [{ skillId: 'skill-s04', revisionId: 'rev-1' }],
        load: () => setupGate.then(() => ['S04 pinned skill text'])
      }
    });
    void startPromise.catch(() => undefined);
    await until(() => ledger.claimFacts('sess-p06fb') !== undefined);
    const holderFence = ledger.claimFacts('sess-p06fb')!.fence;
    // Takeover while the create is still inside its preparing phase.
    await ledger.releaseWriter({
      runId: 'run-p06fb',
      runtimeSessionId: 'sess-p06fb',
      writerFence: holderFence
    });
    const foreign = await ledger.claimWriter(ownershipFor('b'));
    expect(foreign.claimed).toBe(true);
    await until(() => ledger.renewRefusals > 0);
    // Let the (no longer authorized) initialization finish: the create
    // itself completes, but the input handoff refuses under the lost hold.
    releaseSetup();
    await expect(startPromise).rejects.toThrow(/丢失写入租约/);
    // Fail-closed facts: no dispatch ever started (no NEW call beyond the
    // baseline the failed preparing phase could never have produced)…
    expect(client.calls.length).toBe(callsAtStart);
    // …the input was neither accepted nor processed…
    expect(ledger.inputState('run-p06fb', 'in-s04')).toEqual({
      created: true,
      accepted: false,
      processed: false
    });
    // …and the renewal timer CONVERGED: the refusal count froze with it.
    const refusalsAtFailure = ledger.renewRefusals;
    await delay(200);
    expect(ledger.renewRefusals).toBe(refusalsAtFailure);
    // The new owner's claim resumes over the stored log and completes the
    // work the dead initialization never handed over.
    await ledger.releaseWriter({
      runId: 'run-p06fb',
      runtimeSessionId: 'sess-p06fb',
      writerFence: foreign.fence
    });
    let settled = 0;
    const fences: string[] = [];
    const onSettled: RunSettlementCallback = async (_runId, context) => {
      settled += 1;
      fences.push(context.writerFence);
    };
    const selection = await orchestrator.selectOrCreate(
      { ownership: ownershipFor('b'), agentOptions: AGENT_OPTIONS, resume: false },
      onSettled
    );
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('S04: expected the bridge path on takeover');
    const run = selection.run;
    expect(run.ownership.writerFence).not.toBe(holderFence);
    expect(ledger.inputState('run-p06fb', 'in-s04').processed).toBe(false);
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    await until(() => settled === 1, 200);
    expect(settled).toBe(1);
    expect(fences[0]).toBe(run.ownership.writerFence);
    expect(JSON.stringify(client.calls[client.calls.length - 1]!.transcript)).toContain('s04 turn');
  });

  it('mid-stream: a lease lost between intent and receipt closes the dispatch and records the burned write', async () => {
    ledger.seedRun('run-p06fc');
    const callsAtStart = client.calls.length;
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('c'),
      agentOptions: AGENT_OPTIONS,
      resume: false,
      leaseMs: 150
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('P06: expected the bridge path');
    const run = selection.run;
    const f1 = run.ownership.writerFence;
    expect(await orchestrator.deliver('run-p06fc', 'in-m1', 'mid-stream turn')).toBe(true);
    await until(() => client.inFlight);
    // The dispatch sits between its durable intent and its receipt while
    // the holder loses the lease (release + foreign claim + refused renew).
    await ledger.releaseWriter({
      runId: 'run-p06fc',
      runtimeSessionId: 'sess-p06fc',
      writerFence: f1
    });
    const foreign = await ledger.claimWriter(ownershipFor('c'));
    expect(foreign.claimed).toBe(true);
    await until(() => (run.holdState?.()?.lost ?? null) !== null);
    expect(run.holdState?.()?.lost?.reason).toBe('renew-refused');
    client.release();
    await run.whenIdle();
    // The old dispatch was closed MID-STREAM (not left running), and the
    // burned settlement the dead fence refused is RETAINED in the bounded
    // late-write record under its durable call identity — never silently
    // dropped, never persisted.
    const late = run.holdState?.()?.lateWrites ?? [];
    expect(late.length).toBeGreaterThanOrEqual(1);
    expect(late[0]!.callId.startsWith('dsh:sess-p06fc:')).toBe(true);
    expect(late[0]!.cause.length).toBeGreaterThan(0);
    const rows = ledger.correlationsOf('run-p06fc');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.dispatchState).toBe('in-flight');
    expect(rows[0]!.writerFence).toBe(f1);
    expect(rows[0]!.receipt).toBeUndefined();
    // The provider was reached exactly once for THIS turn — the closed
    // stream never re-dispatched under the dead hold (file-scoped client:
    // count relative to the baseline, earlier tests' turns excluded).
    expect(client.calls.length).toBe(callsAtStart + 1);
  });

  it('dispose: a failed durability checkpoint rejects the dispose, stays readable, and clears on retry', async () => {
    const bridge = new AgentRunBridge(generation, ledger);
    try {
      ledger.seedRun('run-p06fd');
      const run = await bridge.start({
        ownership: ownershipFor('d'),
        agentOptions: AGENT_OPTIONS,
        resume: false
      });
      // One completed turn leaves live events in the write-behind buffer;
      // the dispose drain is what must commit them.
      expect(await bridge.deliver(run, 'in-d1', 'dispose turn')).toBe('delivered');
      await until(() => client.inFlight);
      client.release();
      await run.whenIdle();
      // whenIdle already flushed the completed turn. Add a real new audit
      // splice to exercise failure of the next durability checkpoint.
      run.agent.session.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        inserted: []
      });
      backends[0]!.failFlushFor.add('sess-p06fd');
      // The checkpoint failure SURFACES: dispose rejects with it instead of
      // swallowing it after the registries were cleaned.
      await expect(run.dispose()).rejects.toThrow(/durability checkpoint failure/);
      // The run's ownership facts stay readable for diagnostics…
      expect(run.holdState?.()).toEqual({ lost: null, lateWrites: [] });
      // …and after the (fixture) failure clears, a retried dispose runs the
      // full teardown to resolution.
      backends[0]!.failFlushFor.delete('sess-p06fd');
      await run.dispose();
    } finally {
      await bridge.dispose();
    }
  });
});
