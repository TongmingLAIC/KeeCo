import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse,
  type ToolCapability
} from '@keeco/agent-runtime';
import {
  CollaborationService,
  PgCollaborationStore
} from './helpers/retired-collaboration/index.js';
import { reportResourceCleanup } from '@keeco/execution-plane';
import { runApproval } from './helpers/permission-policy.js';

/**
 * F1–F4 joint failure evidence on the real ledger.
 *
 * The store-level contracts (recovery matrix, late-receipt archiving) are
 * covered in tests/agent-runtime.test.ts and tests/external-unknown-receipts.
 * This file proves the JOINT scenario those contracts compose into: two real
 * AgentRunService processes (workerA / workerB) share one PostgreSQL ledger;
 * workerA dies mid-tool-call with the executor still blocked; workerB recovers
 * the expired lease and applies the failure policy — pure work is
 * re-dispatched and converges, external-unknown effects fail the run as
 * unknown_side_effect and are NEVER re-executed; the dead worker's late
 * completion is archived as a fact and never advances anything. A
 * collaboration rewind with in-flight branches proves the rollback barrier:
 * old-generation completions cannot touch the new generation, and sibling
 * participants are unaffected. reportResourceCleanup proves the
 * resource-release accounting the worker/API close paths rely on.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const hasDatabase = existsSync(databaseConfig);
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'ws-1' } as const;
const LEASE_MS = 300;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function isolatedPool(throughVersion?: string): Promise<Pool> {
  const config = await loadConfig(databaseConfig);
  if (!config.database) throw new Error('Integration database is not configured');
  const schema = `joint_failure_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema, throughVersion ? { throughVersion } : {});
  return pool;
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const start = Date.now();
  for (;;) {
    if (await condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Capability whose every invocation is counted and blocked until released. */
class GatedCapability implements ToolCapability {
  readonly version = '1.0.0';
  readonly description = 'gated test capability';
  invocations = 0;
  private gates: Array<() => void> = [];

  constructor(
    readonly id: string,
    readonly sideEffect: 'none' | 'external-unknown'
  ) {}

  async run(): Promise<Record<string, unknown>> {
    this.invocations += 1;
    const invocation = this.invocations;
    await new Promise<void>((resolve) => this.gates.push(resolve));
    return { invocation };
  }

  releaseAll(): void {
    for (const release of this.gates.splice(0)) release();
  }
}

/**
 * Deterministic two-round model: the first turn (no tool replies yet) asks for
 * the configured capability; the turn after a tool reply concludes the run.
 */
class ToolThenFinalModel implements ModelClient {
  readonly id = 'tool-then-final';
  constructor(private readonly capabilityId: string) {}

  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    const replies = request.transcript.filter((entry) => entry.role === 'tool');
    if (replies.length) return { content: 'final answer', toolCalls: [] };
    return {
      content: null,
      toolCalls: [
        {
          id: `tc_${Date.now().toString(36)}`,
          name: this.capabilityId,
          arguments: '{}'
        }
      ]
    };
  }
}

/** Model that blocks every generation until released (in-flight fault seam). */
class BlockingModel implements ModelClient {
  readonly id = 'blocking-model';
  started = 0;
  private gates: Array<() => void> = [];

  async generate(): Promise<ModelResponse> {
    this.started += 1;
    await new Promise<void>((resolve) => this.gates.push(resolve));
    return { content: 'released answer', toolCalls: [] };
  }

  releaseAll(): void {
    for (const release of this.gates.splice(0)) release();
  }
}

interface CrashStack {
  pool: Pool;
  store: PgRunStore;
  workerA: AgentRunService;
  workerB: AgentRunService;
  capability: GatedCapability;
}

async function makeCrashStack(
  capabilityId: string,
  sideEffect: 'none' | 'external-unknown'
): Promise<CrashStack> {
  const pool = await isolatedPool();
  const store = new PgRunStore(pool);
  const capability = new GatedCapability(capabilityId, sideEffect);
  const makeService = (workerId: string) => {
    let idSeq = 0;
    return new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      targets: [new LocalTrustedTarget(new ToolThenFinalModel(capabilityId), [capability])],
      authority: 'f-joint',
      scope: SCOPE,
      workerId,
      leaseTtlMs: LEASE_MS,
      maxConcurrentAttempts: 1,
      makeId: (prefix) => `${prefix}_${workerId}${(idSeq++).toString(36).padStart(6, '0')}`
    });
  };
  return { pool, store, workerA: makeService('wa'), workerB: makeService('wb'), capability };
}

async function submitToolRun(service: AgentRunService, capabilityId: string, key: string) {
  const submitted = await service.submit(
    {
      idempotencyKey: key,
      prompt: `run ${capabilityId}`,
      tools: [capabilityId],
      approvalMode: 'full_access'
    },
    { principal: null }
  );
  if (submitted.outcome !== 'created') throw new Error(`submit: ${submitted.outcome}`);
  return submitted.run.id;
}

describe.skipIf(!hasDatabase)('F1+F2 worker-crash joint recovery (PostgreSQL)', () => {
  it('never re-executes an external-unknown effect: recovery fails the run unknown and the late completion is only archived', async () => {
    const stack = await makeCrashStack('test.f-external', 'external-unknown');
    const runId = await submitToolRun(stack.workerA, 'test.f-external', 'f-ext-0001');

    // workerA drives the run: the model call settles fast, the tool attempt is
    // claimed and the executor blocks inside the capability — then workerA
    // "dies" (no close, no renewal; the executor stays blocked).
    const dispatchA = stack.workerA.dispatchAll();
    await waitFor(() => stack.capability.invocations === 1);

    // The lease expires; workerB recovers. An external-unknown effect has no
    // terminal evidence, so the run fails as unknown_side_effect — the effect
    // must NOT be blindly re-sent (no double execution). recoverExpired is the
    // exact call the worker's recovery pass issues against the shared ledger.
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 250));
    const actions = await stack.store.recoverExpired({ now: new Date(), limit: 10 });
    expect(actions).toContainEqual({
      action: 'run-failed',
      runId,
      code: 'unknown_side_effect',
      message: expect.stringContaining('call_')
    });
    await stack.workerB.recover();
    expect(await stack.workerB.dispatchAll()).toBe(0); // nothing re-dispatchable
    expect(stack.capability.invocations).toBe(1); // the effect ran exactly once

    const failed = await stack.store.getRun(runId);
    expect(failed?.status).toBe('failed');
    expect(failed?.failure?.code).toBe('unknown_side_effect');
    const toolCall = (await stack.store.listCalls(runId)).find((call) => call.kind === 'tool');
    expect(toolCall?.status).toBe('unknown'); // never a fabricated failure
    expect(toolCall?.attemptCount).toBe(1);

    // The dead worker's executor finally returns: its receipt is a fact to
    // archive, never an advance — the failed run and the unknown call stay put.
    stack.capability.releaseAll();
    await dispatchA;
    const events = (await stack.store.listEvents(runId, 0, 200)).events;
    expect(
      events.some(
        (event) =>
          event.type === 'attempt.late_receipt_archived' ||
          event.type === 'attempt.receipt-archived'
      )
    ).toBe(true);
    const after = await stack.store.getRun(runId);
    expect(after?.status).toBe('failed');
    expect(after?.failure?.code).toBe('unknown_side_effect');
    expect((await stack.store.listCalls(runId)).find((call) => call.kind === 'tool')?.status).toBe(
      'unknown'
    );
    expect(stack.capability.invocations).toBe(1);
  });

  it('re-dispatches a pure effect after the crash: the new attempt settles the run, the late duplicate changes nothing', async () => {
    const stack = await makeCrashStack('test.f-pure', 'none');
    const runId = await submitToolRun(stack.workerA, 'test.f-pure', 'f-pure-001');

    const dispatchA = stack.workerA.dispatchAll();
    await waitFor(() => stack.capability.invocations === 1);

    // Lease expiry: a pure effect is safe to re-execute — workerB's recovery
    // re-dispatches the call and a fresh attempt re-enters the capability.
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 250));
    const actions = await stack.store.recoverExpired({ now: new Date(), limit: 10 });
    expect(actions).toContainEqual({
      action: 're-dispatched',
      runId,
      callId: expect.stringContaining('call_')
    });
    await stack.workerB.recover();
    const dispatchB = stack.workerB.dispatchAll();
    await waitFor(() => stack.capability.invocations === 2);

    // Both executors now return: attempt 2 (current generation) settles the
    // tool call; attempt 1 (the dead worker's) is archived as a late fact.
    stack.capability.releaseAll();
    await dispatchA;
    await dispatchB;
    while ((await stack.workerB.dispatchAll()) > 0) {
      /* drain the concluding model call */
    }

    const done = await stack.store.getRun(runId);
    expect(done?.status).toBe('succeeded');
    const toolCall = (await stack.store.listCalls(runId)).find((call) => call.kind === 'tool');
    expect(toolCall?.status).toBe('succeeded');
    expect(toolCall?.attemptCount).toBe(2);
    // The SETTLING receipt came from the recovery attempt, not the zombie one.
    expect(JSON.stringify(toolCall?.result)).toContain('"invocation":2');
    const events = (await stack.store.listEvents(runId, 0, 200)).events;
    expect(
      events.some(
        (event) =>
          event.type === 'attempt.late_receipt_archived' ||
          event.type === 'attempt.receipt-archived'
      )
    ).toBe(true);
  });
});

describe.skipIf(!hasDatabase)(
  'F3 collaboration rollback barrier with in-flight branches (PostgreSQL)',
  () => {
    let pool: Pool;
    let legacyPool: Pool;
    beforeEach(async () => {
      pool = await isolatedPool();
      legacyPool = await isolatedPool('0202');
    });

    it('rewinds a two-branch outer run mid-flight: old completions never advance the new generation', async () => {
      const model = new BlockingModel();
      const runStore = new PgRunStore(pool);
      let idSeq = 0;
      const makeId = (prefix: string) => `${prefix}_f3${(idSeq++).toString(36).padStart(6, '0')}`;
      const runs = new AgentRunService({
        approvalPolicy: runApproval(runStore),
        store: runStore,
        targets: [new LocalTrustedTarget(model, [])],
        authority: 'f-joint',
        scope: SCOPE,
        workerId: 'w-f3',
        leaseTtlMs: 60_000,
        maxConcurrentAttempts: 4,
        makeId
      });
      const collab = new CollaborationService({
        store: new PgCollaborationStore(legacyPool, { pollIntervalMs: 25 }),
        runs,
        runLedger: runStore,
        scope: SCOPE,
        makeId
      });
      const collaboration = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'f3 barrier',
        ownerId: 'user-1'
      });
      const submitted = await collab.submitRun({
        collaborationId: collaboration.id,
        requestKey: 'f3-rewind-01',
        prompt: 'draft in flight',
        agents: ['agent-a', 'agent-b']
      });
      if (submitted.outcome !== 'created') throw new Error('expected created');
      const previousInnerIds = submitted.run.branches!.map((branch) => branch.innerRunId!);

      // Both branches' model calls go on the wire and block — the fault window.
      const dispatch = runs.dispatchAll();
      await waitFor(() => model.started === 2);

      // The rollback barrier: rewind voids the in-flight generation and starts a
      // fresh one; the old branches are cancelled.
      const rewound = await collab.rewind(submitted.run.id);
      expect(rewound.outcome).toBe('accepted');
      const reborn = rewound.outcome === 'accepted' ? rewound.run : undefined;
      const newInnerIds = reborn?.branches?.map((branch) => branch.innerRunId!) ?? [];
      expect(newInnerIds).toHaveLength(2);
      expect(newInnerIds.some((id) => previousInnerIds.includes(id))).toBe(false);
      for (const oldId of previousInnerIds) {
        // Deferred cancel: the in-flight attempt is still blocked, so the old
        // branch is cancelING — the barrier is armed, settlement waits for the
        // attempt to report (or its lease to expire).
        expect(['canceling', 'canceled']).toContain((await runStore.getRun(oldId))?.status);
      }

      // Release the OLD in-flight generations: their completions are archived
      // facts only. The still-pending dispatch pass refills its capacity with
      // the NEW generation's model calls (dispatchAll re-claims as attempts
      // settle), which then block in their own fault window.
      model.releaseAll();
      await waitFor(() => model.started === 4);
      // Converge the new generation purely on its own attempts.
      model.releaseAll();
      await dispatch;
      while ((await runs.dispatchAll()) > 0) {
        /* drain any remainder */
      }

      const converged = await collab.reconcile(submitted.run.id);
      expect(converged?.status).toBe('succeeded');
      expect(converged?.branches?.map((branch) => branch.innerRunId)).toEqual(newInnerIds);
      expect(converged?.branches?.every((branch) => branch.status === 'succeeded')).toBe(true);
      for (const oldId of previousInnerIds) {
        const old = await runStore.getRun(oldId);
        expect(old?.status).toBe('canceled'); // the late completion never resurrected it
        const events = (await runStore.listEvents(oldId, 0, 200)).events;
        expect(events.some((event) => event.type === 'run.succeeded')).toBe(false);
        // The old generation's late model result was absorbed by the cancel
        // barrier: its call settled as canceled, never as a success that could
        // leak into the transcript of any generation.
        const oldCalls = await runStore.listCalls(oldId);
        // Receive ≠ advance: the old generation's late model result was recorded
        // as a fact (the call genuinely succeeded on the wire), but the cancel
        // barrier swallowed the ADVANCE — the driver never continued, so no
        // follow-up call exists and the run never completed.
        expect(oldCalls).toHaveLength(1);
        expect(oldCalls[0]?.status).toBe('succeeded');
      }
    });
  }
);

describe('F4 resource-release accounting (unit)', () => {
  it('waits for each borrower before releasing the next dependency', async () => {
    const closed: string[] = [];
    let entered!: () => void;
    let release!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const firstReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closing = reportResourceCleanup(
      [
        {
          name: 'borrower',
          close: async () => {
            closed.push('borrower');
            entered();
            await firstReleased;
          }
        },
        {
          name: 'dependency',
          close: async () => {
            closed.push('dependency');
          }
        }
      ],
      () => undefined
    );
    await firstEntered;
    expect(closed).toEqual(['borrower']);
    release();
    await closing;
    expect(closed).toEqual(['borrower', 'dependency']);
  });

  it('reports every failed resource by name and throws an aggregate', async () => {
    const messages: string[] = [];
    const closed: string[] = [];
    await expect(
      reportResourceCleanup(
        [
          {
            name: 'sandbox',
            close: () => {
              closed.push('sandbox');
              return Promise.reject(new Error('child process tree survived'));
            }
          },
          {
            name: 'pool',
            close: () => {
              closed.push('pool');
              return Promise.resolve();
            }
          },
          {
            name: 'trace-sink',
            close: () => Promise.reject(new Error('flush failed'))
          }
        ],
        (message) => messages.push(message)
      )
    ).rejects.toThrow('Resource cleanup failed: sandbox, trace-sink');
    // Every resource was awaited even though two failed — no early exit.
    expect(closed).toEqual(['sandbox', 'pool']);
    expect(messages.some((message) => message.includes('sandbox'))).toBe(true);
    expect(messages.some((message) => message.includes('child process tree survived'))).toBe(true);
    expect(messages.some((message) => message.includes('trace-sink'))).toBe(true);
  });

  it('resolves silently when every resource confirms its release', async () => {
    const messages: string[] = [];
    const closed: string[] = [];
    await reportResourceCleanup(
      [
        { name: 'sandbox', close: () => Promise.resolve(closed.push('sandbox')) },
        { name: 'pool', close: () => Promise.resolve(closed.push('pool')) }
      ],
      (message) => messages.push(message)
    );
    expect(closed).toEqual(['sandbox', 'pool']);
    expect(messages).toEqual([]);
  });
});
