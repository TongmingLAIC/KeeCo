// B08/G2: automation pause/delete propagates cancellation to in-flight admitted
// occurrences through the execution authority — never a fake local stop, never
// stealing a live worker's lease, never failing the already-committed write.
// WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { Context, type Fiber } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, type StorageEngine } from '@keeco/storage';
import {
  SqlAutomationStore,
  createAutomationPlugin,
  type AutomationActor,
  type AutomationExecutionPort,
  type AutomationRun,
  type TaskCommand
} from '@keeco/automation';
import {
  BoundSessionEntry,
  NativeAutomationExecution,
  SqlAutomationExecutionRecords
} from '@keeco/execution-plane';
import type { AgentRunService, RunRecord } from '@keeco/agent-runtime';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;

/** Port double: records cancel intents; never pretends execution happened. */
function fakeExecution(
  cancel: (run: AutomationRun) => Promise<'canceling' | 'canceled' | 'missing' | 'terminal'>
): AutomationExecutionPort & { canceled: AutomationRun[] } {
  const canceled: AutomationRun[] = [];
  return {
    canceled,
    async prepare() {
      throw new Error('not used in this suite');
    },
    async find() {
      return null;
    },
    async start() {
      throw new Error('not used in this suite');
    },
    async outcome() {
      return { status: 'running' as const };
    },
    async cancel(run) {
      canceled.push(run);
      return cancel(run);
    }
  };
}

/** A port with no reachable execution authority: an honest no-op, not a fake stop. */
function portWithoutCancel(): AutomationExecutionPort {
  return {
    async prepare() {
      throw new Error('not used in this suite');
    },
    async find() {
      return null;
    },
    async start() {
      throw new Error('not used in this suite');
    },
    async outcome() {
      return { status: 'running' as const };
    }
  };
}

describePg('automation pause/delete cancels in-flight admitted occurrences (B08/G2)', () => {
  let pool: Pool;
  let schema: string;
  let store: SqlAutomationStore;
  let now: Date;
  const fibers: Fiber[] = [];
  const actor: AutomationActor = { tenantId: 'p13-automation-tenant', userId: 'owner' };
  const stranger: AutomationActor = { tenantId: 'p13-automation-tenant', userId: 'stranger' };
  const command: TaskCommand = {
    name: 'Nightly digest',
    prompt: 'Summarize the day',
    agentId: 'installed-agent',
    permission: 'request_approval',
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }
  };
  const occurrenceInput = (name: string) => ({
    name,
    prompt: command.prompt,
    agentId: command.agentId,
    modelId: '',
    permission: command.permission,
    schedule: command.schedule,
    enabled: true,
    source: 'manual' as const
  });

  beforeEach(async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Test database required');
    schema = `automationp13_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    now = new Date('2026-09-22T00:00:00Z');
    store = new SqlAutomationStore(postgresEngine(pool), { now: () => now });
  });
  afterEach(async () => {
    for (const fiber of fibers.splice(0)) await fiber.dispose();
    try {
      await pool?.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  const mountHost = async (execution: AutomationExecutionPort) => {
    const context = new Context();
    // Same fixed clock as the seeding store: the host's settle/selection SQL
    // compares lease_until against ITS clock, so a lease seeded at +60s from
    // the fixed clock must also be judged by that clock (the real clock would
    // see it as long expired and wrongly settle the leased row).
    const fiber = context.plugin(
      createAutomationPlugin({ store, execution, autoPoll: false, now: () => now })
    );
    fibers.push(fiber);
    await fiber;
    return context.automation;
  };

  /** Seeds one occurrence row directly; the dispatcher paths are not under test here. */
  const seedRun = async (
    taskId: string,
    options: {
      status?: 'pending' | 'running' | 'skipped' | 'failed';
      agentExecutionId?: string | null;
      leaseUntil?: Date | null;
      attempts?: number;
      offsetMs?: number;
    } = {}
  ): Promise<string> => {
    const id = `autrun_${randomBytes(6).toString('hex')}`;
    const at = new Date(now.getTime() - 60_000 + (options.offsetMs ?? 0));
    await pool.query(
      `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,
         agent_execution_id,lease_until,attempts,available_at,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$6,$6)`,
      [
        id,
        actor.tenantId,
        actor.userId,
        taskId,
        options.status ?? 'pending',
        at,
        JSON.stringify(occurrenceInput(`Occurrence ${id}`)),
        options.agentExecutionId ?? null,
        options.leaseUntil ?? null,
        options.attempts ?? 0
      ]
    );
    return id;
  };
  const runById = async (runId: string): Promise<AutomationRun> => {
    const runs = await store.listRuns(actor);
    const found = runs.find((run) => run.id === runId);
    if (!found) throw new Error(`seeded run vanished: ${runId}`);
    return found;
  };

  it('pausing cancels the in-flight occurrence through the authority and settles it; pending work skips', async () => {
    const task = await store.write(actor, command);
    const execution = fakeExecution(async () => 'canceling');
    const host = await mountHost(execution);
    const runningId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_admitted'
    });
    const pendingId = await seedRun(task.id, { status: 'pending', attempts: 0, offsetMs: 1000 });
    const paused = await host.setEnabled(actor, task.id, false);
    expect(paused.enabled).toBe(false);
    // The stop went to the execution authority for the admitted run only.
    expect(execution.canceled.map((run) => run.id)).toEqual([runningId]);
    expect((await runById(runningId)).status).toBe('failed');
    expect((await runById(runningId)).reason).toBe('task_paused');
    expect((await runById(pendingId)).status).toBe('skipped');
    expect((await runById(pendingId)).reason).toBe('task_paused');
  });

  it('preserves an admitted one-shot on edit replay and still honors an explicit pause', async () => {
    const execution = fakeExecution(async () => 'canceling');
    const host = await mountHost(execution);
    const runAt = '2026-09-22T01:00:00.000Z';
    const task = await host.write(actor, {
      ...command,
      schedule: { kind: 'once', runAt, timezone: 'UTC' }
    });
    now = new Date(runAt);
    const edit: TaskCommand = { name: 'Edited', patchFields: ['name'], idempotencyKey: 'rename' };
    await host.write(actor, edit, task.id);
    expect(await store.materializeDue()).toBe(1);
    const work = (await store.claim())!;
    expect(await store.savePrepared(work, {})).toBe(true);
    expect(await store.started(work, 'exe_admitted')).toBe(true);

    expect((await host.write(actor, edit, task.id)).enabled).toBe(false);
    expect(execution.canceled).toEqual([]);
    expect((await runById(work.run.id)).status).toBe('running');
    await host.setEnabled(actor, task.id, false);
    expect(execution.canceled.map((run) => run.id)).toEqual([work.run.id]);
  });

  it('a live lease-holding worker keeps ownership: the stop is recorded, the row is not stolen', async () => {
    const task = await store.write(actor, command);
    const execution = fakeExecution(async () => 'canceling');
    const host = await mountHost(execution);
    const runningId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_leased',
      leaseUntil: new Date(now.getTime() + 60_000)
    });
    await host.setEnabled(actor, task.id, false);
    expect(execution.canceled.map((run) => run.id)).toEqual([runningId]);
    // The maintenance settle must not land while a worker holds the lease;
    // that worker converges the run through its own outcome()→finish().
    const row = await runById(runningId);
    expect(row.status).toBe('running');
  });

  it('one occurrence failing to cancel never fails the committed pause; the rest still stop', async () => {
    const task = await store.write(actor, command);
    const execution = fakeExecution(async (run) => {
      if (run.agentExecutionId === 'exe_broken') throw new Error('authority unreachable');
      return 'canceled';
    });
    const host = await mountHost(execution);
    const brokenId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_broken'
    });
    const healthyId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_healthy',
      offsetMs: 1000
    });
    const paused = await host.write(actor, { enabled: false, patchFields: ['enabled'] }, task.id);
    expect(paused.enabled).toBe(false);
    expect((await runById(brokenId)).status).toBe('running');
    expect((await runById(healthyId)).status).toBe('failed');
    expect((await runById(healthyId)).reason).toBe('task_paused');
  });

  it('a port with no cancel hook is an honest no-op: nothing is settled or faked', async () => {
    const task = await store.write(actor, command);
    const host = await mountHost(portWithoutCancel());
    const runningId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_orphan'
    });
    await expect(host.setEnabled(actor, task.id, false)).resolves.toMatchObject({
      enabled: false
    });
    expect((await runById(runningId)).status).toBe('running');
  });

  it('delete cancels in-flight occurrences, skips pending work, and reports the count', async () => {
    const task = await store.write(actor, command);
    const execution = fakeExecution(async () => 'canceled');
    const host = await mountHost(execution);
    const runningId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_delete'
    });
    const pendingId = await seedRun(task.id, { status: 'pending', attempts: 0, offsetMs: 1000 });
    const canceledInFlight = await host.delete(actor, task.id);
    expect(canceledInFlight).toBe(1);
    expect((await runById(runningId)).status).toBe('failed');
    expect((await runById(runningId)).reason).toBe('task_deleted');
    expect((await runById(pendingId)).status).toBe('skipped');
    expect((await runById(pendingId)).reason).toBe('task_deleted');
    await expect(store.get(actor, task.id)).rejects.toThrow(/not found/);
  });

  it("'terminal' and 'missing' verdicts leave occurrences to convergence instead of settling them", async () => {
    const task = await store.write(actor, command);
    const execution = fakeExecution(async (run) =>
      run.agentExecutionId === 'exe_finished' ? 'terminal' : 'missing'
    );
    const host = await mountHost(execution);
    const finishedId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_finished'
    });
    const missingId = await seedRun(task.id, {
      status: 'running',
      // Admitted (B08 selects only agent_execution_id IS NOT NULL rows); the
      // AUTHORITY then reports the native Run gone — that verdict is 'missing'.
      agentExecutionId: 'exe_missing',
      offsetMs: 1000
    });
    await host.setEnabled(actor, task.id, false);
    expect(execution.canceled).toHaveLength(2);
    expect((await runById(finishedId)).status).toBe('running');
    expect((await runById(missingId)).status).toBe('running');
  });

  it('inFlight is owner-scoped and returns only admitted running occurrences', async () => {
    const task = await store.write(actor, command);
    const strangerTask = await store.write(stranger, {
      ...command,
      name: 'Stranger nightly digest'
    });
    const admittedId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_scoped'
    });
    const pendingId = await seedRun(task.id, { status: 'pending', attempts: 0, offsetMs: 1000 });
    await pool.query(
      `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,
         agent_execution_id,available_at,created_at)
       VALUES($1,$2,$3,$4,'running',$5,$6,'exe_stranger',$5,$5)`,
      [
        `autrun_${randomBytes(6).toString('hex')}`,
        stranger.tenantId,
        stranger.userId,
        strangerTask.id,
        new Date(now.getTime() - 60_000),
        JSON.stringify(occurrenceInput('Stranger occurrence'))
      ]
    );
    const scoped = await store.inFlight(actor, task.id);
    expect(scoped.map((run) => run.id)).toEqual([admittedId]);
    expect(scoped[0]!.agentExecutionId).toBe('exe_scoped');
    expect(scoped.some((run) => run.id === pendingId)).toBe(false);
    expect(await store.inFlight(stranger, strangerTask.id)).toHaveLength(1);
  });

  it('settleCanceling is exactly-once and refuses terminal rows', async () => {
    const task = await store.write(actor, command);
    const runningId = await seedRun(task.id, {
      status: 'running',
      agentExecutionId: 'exe_once'
    });
    const settledId = await seedRun(task.id, {
      status: 'failed',
      agentExecutionId: 'exe_done',
      offsetMs: 1000
    });
    expect(await store.settleCanceling(runningId, 'task_paused')).toBe(true);
    expect(await store.settleCanceling(runningId, 'task_paused')).toBe(false);
    expect(await store.settleCanceling(settledId, 'task_paused')).toBe(false);
    expect((await runById(runningId)).reason).toBe('task_paused');
  });
});

describe('NativeAutomationExecution.cancel maps the execution authority verdict (B08/G2)', () => {
  const nativeRun = {
    id: 'run_native',
    tenantId: 'tenant',
    workspaceId: 'ws',
    input: { principal: { subject: { kind: 'user', id: 'owner' } } }
  } as unknown as RunRecord;
  const make = (
    rows: { native_run_id: string | null }[],
    rowCount: number,
    cancel: ReturnType<typeof vi.fn>,
    entry?: { sessionEntry: () => BoundSessionEntry; nativeRun: RunRecord }
  ) => {
    const query = vi.fn().mockResolvedValue({
      rows: rows.map((row) => ({
        id: 'exe_x',
        tenant_id: 'tenant',
        owner_user_id: 'owner',
        workspace_id: 'ws',
        ...row
      })),
      rowCount
    });
    return {
      execution: new NativeAutomationExecution({
        records: new SqlAutomationExecutionRecords({ query } as unknown as StorageEngine),
        ledger: { getRun: async () => entry?.nativeRun ?? nativeRun } as never,
        runs: { cancel } as unknown as AgentRunService,
        resolver: null as never,
        lifecycle: null as never,
        workspaceId: 'ws',
        ...(entry ? { sessionEntry: entry.sessionEntry } : {})
      }),
      query
    };
  };
  const run = {
    id: 'autrun_x',
    tenantId: 'tenant',
    ownerUserId: 'owner',
    agentExecutionId: 'exe_x'
  } as AutomationRun;

  it('no recorded execution, or a record without a native Run, is missing — nothing is canceled', async () => {
    const cancel = vi.fn();
    const absent = make([], 0, cancel);
    await expect(absent.execution.cancel(run)).resolves.toBe('missing');
    const nullRun = make([{ native_run_id: null }], 1, cancel);
    await expect(nullRun.execution.cancel(run)).resolves.toBe('missing');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('accepted stop intents pass through: canceled and canceling', async () => {
    const canceled = make(
      [{ native_run_id: 'run_native' }],
      1,
      vi.fn().mockResolvedValue({ outcome: 'canceled', run: nativeRun })
    );
    await expect(canceled.execution.cancel(run)).resolves.toBe('canceled');
    const canceling = make(
      [{ native_run_id: 'run_native' }],
      1,
      vi.fn().mockResolvedValue({ outcome: 'canceling', run: nativeRun })
    );
    await expect(canceling.execution.cancel(run)).resolves.toBe('canceling');
  });

  it('stops only the automation Run when it used an existing Session', async () => {
    const control = vi.fn();
    const resolveAlias = vi.fn().mockResolvedValue(null);
    const entry = new BoundSessionEntry({
      sessions: { control } as never,
      store: { resolveAlias } as never,
      admission: null as never,
      ledger: null as never,
      questions: null as never
    });
    const adopted = {
      ...nativeRun,
      input: { ...nativeRun.input, sessionContext: { sessionId: 'existing-session' } }
    } as RunRecord;
    const cancel = vi.fn().mockResolvedValue({ outcome: 'canceled', run: adopted });
    const { execution } = make([{ native_run_id: adopted.id }], 1, cancel, {
      sessionEntry: () => entry,
      nativeRun: adopted
    });
    await expect(execution.cancel(run)).resolves.toBe('canceled');
    expect(resolveAlias).toHaveBeenCalledWith('tenant', 'agent-execution', run.id);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(adopted.id);
    expect(control).not.toHaveBeenCalled();
  });

  it('routes graph cancellation to the graph execution owner', async () => {
    const plainCancel = vi.fn();
    const graphCancel = vi.fn(async () => ({ outcome: 'canceled', run: nativeRun }));
    const execution = new NativeAutomationExecution({
      records: new SqlAutomationExecutionRecords({
        query: async () => ({
          rows: [
            {
              id: 'exe_x',
              tenant_id: 'tenant',
              owner_user_id: 'owner',
              workspace_id: 'ws',
              native_run_id: 'run_native'
            }
          ],
          rowCount: 1
        })
      } as never),
      ledger: { getRun: async () => ({ ...nativeRun, binding: { graph: {} } }) } as never,
      runs: { cancel: plainCancel } as never,
      graphRuns: { cancel: graphCancel } as never,
      resolver: null as never,
      lifecycle: null as never,
      workspaceId: 'ws'
    });
    await expect(execution.cancel(run)).resolves.toBe('canceled');
    expect(graphCancel).toHaveBeenCalledWith('run_native');
    expect(plainCancel).not.toHaveBeenCalled();
  });

  it('authority refusals map to missing/terminal and are never reported as stopped', async () => {
    const missing = make(
      [{ native_run_id: 'run_native' }],
      1,
      vi.fn().mockResolvedValue({ outcome: 'rejected', reason: 'run-missing' })
    );
    await expect(missing.execution.cancel(run)).resolves.toBe('missing');
    const terminal = make(
      [{ native_run_id: 'run_native' }],
      1,
      vi.fn().mockResolvedValue({ outcome: 'rejected', reason: 'terminal' })
    );
    await expect(terminal.execution.cancel(run)).resolves.toBe('terminal');
    // A version conflict cannot occur without expectedVersion; if one ever
    // does, the occurrence is left to convergence rather than settled.
    const conflicted = make(
      [{ native_run_id: 'run_native' }],
      1,
      vi.fn().mockResolvedValue({ outcome: 'rejected', reason: 'version-conflict' })
    );
    await expect(conflicted.execution.cancel(run)).resolves.toBe('terminal');
  });
});
