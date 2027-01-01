import { accountWorld } from './helpers/account-world.js';
/**
 * R09: unified entry routing over the run's own sealed composition.
 *
 * Covers the routing core's building blocks as one contract across the
 * in-memory and PostgreSQL stores: refuseQueuedRun (the terminal pending→failed
 * routing refusal, R09.2), the sealed/legacy/historical composition identities
 * that drive every router and the conjoined canServeRun guard, and the
 * orchestrator's no-generation / fence-race classification. WRITTEN, NOT RUN —
 * the unified verification phase executes these.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunBudget } from '@keeco/contracts';

import {
  InMemoryRunStore,
  PgRunStore,
  canTransitionRun,
  initialDriverState,
  runMatchesComposition,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  QueuedRunClaimError
} from '@keeco/execution-plane';
import type { RunLedgerPort } from '@keeco/harness';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
const T0 = new Date('2026-09-28T00:00:00Z');

/** A pending run exactly as an entry's durable accept leaves it. */
async function seedPendingRun(store: RunStore, id: string): Promise<RunRecord> {
  const submitted = await store.submitRun({
    runId: id,
    taskId: `task_${id}`,
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    authority: 'local',
    idempotencyKey: `key-${id}`,
    idempotencyDigest: 'digest-r09',
    prompt: 'route me',
    tools: [],
    budget: BUDGET,
    binding: null,
    principal: null,
    history: null,
    now: T0
  });
  if (submitted.outcome !== 'created') throw new Error('seed submit failed');
  const run = await store.getRun(id);
  if (!run) throw new Error('seed run missing');
  return run;
}

/** pending → running through the driver's own legal path. */
async function seedRunningRun(store: RunStore, id: string): Promise<RunRecord> {
  await seedPendingRun(store, id);
  const advanced = await store.advanceDriver(
    id,
    0,
    { status: 'running', driverState: initialDriverState('route me') },
    T0
  );
  if (!advanced) throw new Error('seed advance failed');
  return advanced;
}

/** The store contract half: identical refusal semantics on both stores. */
function refuseQueuedRunContract(
  name: string,
  makeStore: () => Promise<RunStore>,
  cleanup?: () => Promise<void>
) {
  describe(`${name} refuseQueuedRun contract (R09.2)`, () => {
    beforeEach(async () => {
      await cleanup?.();
    });

    it('fails a pending run terminally with the routing refusal code', async () => {
      const store = await makeStore();
      const run = await seedPendingRun(store, 'run_r09_refuse');
      expect(run.status).toBe('pending');
      const refusal = await store.refuseQueuedRun(run.id, new Date(T0.getTime() + 5_000), {
        code: 'model_unavailable',
        message:
          'run has a sealed composition but no resolvable model binding; refused at routing (R09.2)'
      });
      expect(refusal.refused).toBe(true);
      const after = await store.getRun(run.id);
      expect(after?.status).toBe('failed');
      expect(after?.failure).toEqual({
        code: 'model_unavailable',
        message:
          'run has a sealed composition but no resolvable model binding; refused at routing (R09.2)'
      });
      expect(after?.driverVersion).toBeGreaterThan(run.driverVersion);
    });

    it('is idempotent-safe: a second refusal of the same run reports refused=false and keeps the original failure', async () => {
      const store = await makeStore();
      const run = await seedPendingRun(store, 'run_r09_twice');
      const first = await store.refuseQueuedRun(run.id, new Date(T0.getTime() + 5_000), {
        code: 'model_unavailable',
        message: 'first refusal'
      });
      expect(first.refused).toBe(true);
      const second = await store.refuseQueuedRun(run.id, new Date(T0.getTime() + 6_000), {
        code: 'internal_error',
        message: 'second refusal must not overwrite'
      });
      expect(second.refused).toBe(false);
      const after = await store.getRun(run.id);
      expect(after?.status).toBe('failed');
      expect(after?.failure?.message).toBe('first refusal');
    });

    it('never refuses a running run — the dispatch loop owns it', async () => {
      const store = await makeStore();
      const run = await seedRunningRun(store, 'run_r09_running');
      const refusal = await store.refuseQueuedRun(run.id, new Date(T0.getTime() + 5_000), {
        code: 'model_unavailable',
        message: 'late routing refusal'
      });
      expect(refusal.refused).toBe(false);
      const after = await store.getRun(run.id);
      expect(after?.status).toBe('running');
      expect(after?.failure).toBeNull();
    });

    it('never refuses a terminal run and never touches an unknown id', async () => {
      const store = await makeStore();
      const run = await seedRunningRun(store, 'run_r09_succeed');
      const succeeded = await store.advanceDriver(
        run.id,
        run.driverVersion,
        { status: 'succeeded', output: 'done' },
        new Date(T0.getTime() + 7_000)
      );
      expect(succeeded?.status).toBe('succeeded');
      const refusal = await store.refuseQueuedRun(run.id, new Date(T0.getTime() + 8_000), {
        code: 'model_unavailable',
        message: 'too late'
      });
      expect(refusal.refused).toBe(false);
      const after = await store.getRun(run.id);
      expect(after?.status).toBe('succeeded');
      const unknown = await store.refuseQueuedRun('run_r09_missing', T0, {
        code: 'model_unavailable',
        message: 'no such run'
      });
      expect(unknown.refused).toBe(false);
    });
  });
}

refuseQueuedRunContract('in-memory', async () => new InMemoryRunStore());

const databaseConfig = resolve('.local/test-database.yaml');
const databaseCleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of databaseCleanup.splice(0).reverse()) await close();
});
if (existsSync(databaseConfig)) {
  refuseQueuedRunContract('PostgreSQL', async () => {
    const world = await accountWorld(databaseCleanup, 'entry_routing');
    return new PgRunStore(world.pool);
  });
}

describe('R09 composition identity drives every router (R09.2/R09.4)', () => {
  const legacyRun = {
    composition: { publicationId: null, generation: 1 }
  } as RunRecord;
  const sealedRun = {
    composition: { publicationId: 'sha256:abc', generation: 1 }
  } as RunRecord;
  const historicalRun = {} as RunRecord; // pre-composition row: proves nothing

  it('matches the explicitly-marked legacy identity against localPublicationId null only', () => {
    expect(runMatchesComposition(legacyRun, null)).toBe(true);
    expect(runMatchesComposition(legacyRun, 'sha256:abc')).toBe(false);
  });

  it('matches a sealed run against exactly its sealed publication', () => {
    expect(runMatchesComposition(sealedRun, 'sha256:abc')).toBe(true);
    expect(runMatchesComposition(sealedRun, 'sha256:other')).toBe(false);
    // The legacy loop must never pick up a sealed run, even "while unrouted".
    expect(runMatchesComposition(sealedRun, null)).toBe(false);
  });

  it('matches a composition-less historical run against NOTHING — both loops exclude it', () => {
    expect(runMatchesComposition(historicalRun, null)).toBe(false);
    expect(runMatchesComposition(historicalRun, 'sha256:abc')).toBe(false);
  });

  it('permits pending → failed (the routing refusal) and nothing terminal backwards', () => {
    expect(canTransitionRun('pending', 'failed')).toBe(true);
    expect(canTransitionRun('pending', 'running')).toBe(true);
    expect(canTransitionRun('failed', 'pending')).toBe(false);
    expect(canTransitionRun('succeeded', 'failed')).toBe(false);
  });
});

describe('R09 orchestrator classification without a generation (I-12 either/or)', () => {
  it('selects legacy with the documented reason when no generation is mounted', async () => {
    const harness = new HarnessBootstrap({ role: 'api', ownerId: 'test-owner' });
    const ledger = {
      claimWriter: async () => {
        throw new Error('must not claim without a generation');
      }
    } as unknown as RunLedgerPort;
    const orchestrator = new AgentRunOrchestrator({ bootstrap: harness, ledger });
    try {
      const selection = await orchestrator.selectOrCreate({
        ownership: {
          tenantId: 'tenant-a',
          conversationId: 'conv:1',
          runId: 'run_no_gen',
          runtimeSessionId: 'dsh-1',
          publicationId: 'sha256:abc',
          generationId: 'gen-1',
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'echo', model: 'echo-1' },
        resume: false
      });
      expect(selection.path).toBe('legacy');
      if (selection.path === 'legacy')
        expect(selection.reason).toContain('本进程未挂载 harness 代次');
      // No run was registered as bridged: the ledger loop keeps full ownership.
      expect(orchestrator.bridgedRunIds()).toEqual([]);
      // Delivering to an unbridged run reports false — never a silent no-op.
      expect(await orchestrator.deliver('run_no_gen', 'initial', 'hello')).toBe(false);
    } finally {
      await orchestrator.dispose();
      await harness.close();
    }
  });

  it('classifies typed claim refusals by reason — never by message text (F02.1)', () => {
    // Since F02.1 the bridge's atomic claim refuses through the TYPED
    // QueuedRunClaimError: entries branch on detail.reason (writer-conflict
    // → 'bridge' — a live fence holder IS a DSH loop that settles the run;
    // wrong-publication/terminal → 'unrouted'; already-advancing → the legacy
    // loop owns it) and rethrow only 'not-found' as an integrity problem.
    // The writer-conflict MESSAGE keeps the 'held by live fence' shape solely
    // for log continuity — no router parses it anymore.
    const conflict = new QueuedRunClaimError({
      runId: 'run_r09_conflict',
      runtimeSessionId: 'dsh-1',
      publicationId: 'sha256:abc',
      reason: 'writer-conflict',
      currentFence: '2026-09-28T00:00:00.000Z/test-owner/1'
    });
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict.detail.reason).toBe('writer-conflict');
    expect(conflict.detail.currentFence).toBe('2026-09-28T00:00:00.000Z/test-owner/1');
    expect(/held by live fence/.test(conflict.message)).toBe(true);
    const mismatch = new QueuedRunClaimError({
      runId: 'run_r09_seal',
      runtimeSessionId: 'dsh-2',
      publicationId: 'sha256:abc',
      reason: 'wrong-publication',
      sealedPublicationId: 'sha256:other'
    });
    expect(mismatch.detail.reason).toBe('wrong-publication');
    expect(mismatch.detail.sealedPublicationId).toBe('sha256:other');
    expect(/held by live fence/.test(mismatch.message)).toBe(false);
    // A plain error with a similar message is NOT a claim verdict — the
    // instanceof check every entry performs must reject it.
    const lookalike = new Error('session dsh-1 is held by ANOTHER writer');
    expect(lookalike instanceof QueuedRunClaimError).toBe(false);
  });
});
