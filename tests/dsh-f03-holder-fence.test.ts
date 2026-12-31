/**
 * F03: the holder fence and lease-loss convergence on the REAL bridge
 * path. WRITTEN, NOT RUN — the unified verification phase executes
 * these.
 *
 * What this proves through the real AgentRunOrchestrator → AgentRunBridge →
 * `llm/stream` waterfall over the fixture MemoryRunLedger:
 * - F03.1 — the claim-time fence is IMMUTABLE in the hold registry: a
 *   database-level foreign takeover (release + re-claim) never changes the
 *   old holder's `ownership.writerFence`, and the old holder's late receipt
 *   write refuses (LateWriteError) and lands in the bounded late-write
 *   record instead of persisting.
 * - F03.2 — a refused lease renewal loses the hold immediately (bounded time
 *   via the tightened leaseMs): delivery returns false and persists nothing,
 *   and a fresh dispatch under the dead hold refuses BEFORE any intent is
 *   written.
 * - F03.3 — one dispatch mints ONE attempt id, and the receipt write carries
 *   the same value the intent minted (no fabricated second attempt).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import type { GenerateOptions, StreamChunk } from '@keeco/harness/runtime/types';
import { LateWriteError } from '@keeco/harness';
import type { HarnessGeneration, SessionClaimInput } from '@keeco/harness';
import { AgentRunOrchestrator, HarnessBootstrap, dispatchCallId } from '@keeco/execution-plane';
import type { GovernedInvocationInput } from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';
import type { CorrelationRow } from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'f03-model' };

describe('F03 — immutable holder fence and lease-loss convergence (bridge path)', () => {
  // P06: one physical stored log behind the ledger's accept transaction and
  // the persistence backend's stat/read — deliver() walks the full loop-path
  // handoff against it.
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const resolverInputs: GovernedInvocationInput[] = [];
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'f03-owner' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  const backends: MemorySessionPersistence[] = [];
  let generation!: HarnessGeneration;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-f03',
    conversationId: 'conv-f03',
    runId: `run-f03${suffix}`,
    runtimeSessionId: `sess-f03${suffix}`,
    publicationId: 'pub-f03',
    generationId: 'gen-f03',
    createdAt: new Date().toISOString()
  });

  const streamOptions = (suffix: string): GenerateOptions => ({
    provider: 'governed',
    model: 'f03-model',
    sessionId: SessionId(`sess-f03${suffix}`),
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: `probe ${suffix}` }],
        source: { kind: 'user' }
      })
    ] as never
  });

  const consume = async (options: GenerateOptions): Promise<StreamChunk[]> => {
    const service = generation.internalContext().get('llm') as {
      stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    };
    const chunks: StreamChunk[] = [];
    for await (const chunk of service.stream(options)) chunks.push(chunk);
    return chunks;
  };

  beforeAll(async () => {
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-f03',
      ownerId: 'f03-owner',
      entries: [{ id: 'e-f03-persist', name: 'f03-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'f03-memory-persistence',
            createMemoryPersistencePlugin('f03-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'F03 gated fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        resolverInputs.push(input);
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

  it('F03.1: a DB-level takeover never re-fences the live hold — its late write refuses and lands in the bounded record', async () => {
    const ownership = ownershipFor('a');
    ledger.seedRun('run-f03a');
    const selection = await orchestrator.selectOrCreate({
      ownership,
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F03: expected the bridge path');
    const run = selection.run;
    const f1 = run.ownership.writerFence;
    expect(f1).toMatch(/^fence:/);
    // One dispatch sits between its intent and its receipt: the client's gate
    // holds the stream open while the durable world moves underneath it.
    const options = streamOptions('a');
    const callId = dispatchCallId(options);
    const consumed = consume(options);
    await until(() => client.calls.length === 1);
    const beginAt = ledger.events.indexOf(`begin:new:${callId}`);
    const providerAt = ledger.events.indexOf('provider');
    expect(beginAt).toBeGreaterThanOrEqual(0);
    expect(providerAt).toBeGreaterThan(beginAt);
    // Database-level takeover: the mapping survives release, a foreign claim
    // mints a NEW fence — the stale process must never borrow it.
    await ledger.releaseWriter({
      runId: 'run-f03a',
      runtimeSessionId: 'sess-f03a',
      writerFence: f1
    });
    const foreign = await ledger.claimWriter(ownership);
    expect(foreign.claimed).toBe(true);
    expect(foreign.fence).not.toBe(f1);
    client.release();
    let rejected: unknown;
    try {
      await consumed;
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toMatchObject({
      message: 'native_model_receipt_unconfirmed',
      cause: expect.any(LateWriteError)
    });
    // The hold NEVER re-read the database: its ownership keeps the claim-time
    // fence, and the lease-loss convergence has not (yet) fired either — a
    // takeover is not a renewal refusal.
    expect(run.ownership.writerFence).toBe(f1);
    // NB: lost is legitimately null here — a plain `?? 'hold-absent'` on the
    // .lost value would misread "not lost" as "holdState absent" (null is
    // nullish too), so the absent-holdState fallback stays on the ACCESSOR.
    expect(run.holdState ? run.holdState().lost : 'hold-absent').toBeNull();
    // The fenced write is EXPECTED and never silently dropped: it lands in the
    // bounded late-write record under its durable call identity.
    const late = run.holdState?.()?.lateWrites ?? [];
    expect(late.length).toBe(1);
    expect(late[0]!.callId).toBe(callId);
    expect(late[0]!.cause.length).toBeGreaterThan(0);
    // Nothing the fenced writer attempted persisted: the intent stays open
    // under the OLD fence, exactly as the durable row would read it.
    const stored = (await ledger.loadCorrelations('run-f03a')).find(
      (row) => row.callId === callId
    ) as CorrelationRow | undefined;
    expect(stored?.dispatchState).toBe('in-flight');
    expect(stored?.writerFence).toBe(f1);
    expect(stored?.receipt).toBeUndefined();
  });

  it('F03.2: a refused renewal loses the hold — delivery and fresh dispatch refuse and persist nothing', async () => {
    const ownership = ownershipFor('b');
    ledger.seedRun('run-f03b');
    const selection = await orchestrator.selectOrCreate({
      ownership,
      agentOptions: AGENT_OPTIONS,
      resume: false,
      // Renewal fires every ~50ms so lease-loss converges in bounded time.
      leaseMs: 150
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F03: expected the bridge path');
    const run = selection.run;
    const f1 = run.ownership.writerFence;
    await ledger.releaseWriter({
      runId: 'run-f03b',
      runtimeSessionId: 'sess-f03b',
      writerFence: f1
    });
    const foreign = await ledger.claimWriter(ownership);
    expect(foreign.claimed).toBe(true);
    await until(() => (run.holdState?.()?.lost ?? null) !== null);
    expect(run.holdState?.()?.lost?.reason).toBe('renew-refused');
    // Diagnostics keep the claim-time truth readable even after the loss.
    expect(run.ownership.writerFence).toBe(f1);
    // Delivery refuses AND persists nothing — the input waits for the next
    // holder's claim-time reconcile, never half-lands.
    expect(await orchestrator.deliver('run-f03b', 'input-f03b', 'too late')).toBe(false);
    expect(ledger.inputState('run-f03b', 'input-f03b')).toEqual({
      created: false,
      accepted: false,
      processed: false
    });
    // A fresh dispatch under the dead hold refuses BEFORE any intent is
    // written and before the provider is ever reached.
    const callsBefore = client.calls.length;
    let rejected: unknown;
    try {
      await consume(streamOptions('b'));
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toMatch(/丢失写入租约/);
    expect(client.calls.length).toBe(callsBefore);
    expect(ledger.correlationsOf('run-f03b')).toEqual([]);
  });

  it('F03.3: one dispatch mints one attempt id — the receipt write carries the intent’s value', async () => {
    const ownership = ownershipFor('c');
    ledger.seedRun('run-f03c');
    const selection = await orchestrator.selectOrCreate({
      ownership,
      agentOptions: AGENT_OPTIONS,
      resume: false
    });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('F03: expected the bridge path');
    const run = selection.run;
    expect(await orchestrator.deliver('run-f03c', 'input-c1', 'Run the parity turn')).toBe(true);
    await until(() => client.inFlight);
    client.release();
    await run.whenIdle();
    const rows = ledger.correlationsOf('run-f03c');
    expect(rows.length).toBe(1);
    const row = rows[0] as CorrelationRow;
    expect(row.kind).toBe('model');
    expect(row.dispatchState).toBe('completed');
    expect(row.receipt?.outcome).toBe('succeeded');
    // The receipt write carried the SAME attempt id the intent minted — a
    // value differing from `attemptId` is exactly the reminted-at-receipt
    // defect (a fabricated second attempt matching no recorded intent).
    expect(row.receiptAttemptId).toBeDefined();
    expect(row.receiptAttemptId).toBe(row.attemptId);
    expect(row.attemptId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
