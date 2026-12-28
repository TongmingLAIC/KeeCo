import {
  checkCatchupEdit,
  checkOnceZoneEdit,
  checkRescheduleAfterEdit
} from './helpers/automation-edit-catchup.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import {
  AutomationDispatcher,
  AutomationAdmissionRefused,
  SqlAutomationStore,
  createAutomationPlugin,
  type TaskCommand,
  type AutomationExecutionPort
} from '@keeco/automation';
import { purgePersonalBusinessData } from '../packages/identity/src/personal-space-purge.js';
import { modelRoutingStore } from '../apps/api/src/model-routing.js';
import { newEntityId } from '@keeco/ids';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
describePg('automation durable owner-scoped work', () => {
  let pool: Pool;
  let schema: string;
  let store: SqlAutomationStore;
  let now: Date;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const command: TaskCommand = {
    name: 'Daily work',
    prompt: 'Read the report',
    agentId: 'installed-agent',
    permission: 'request_approval',
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
  };
  beforeEach(async () => {
    const config = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!config.database) throw new Error('Test database required');
    schema = `automation_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    now = new Date('2026-09-22T00:00:00Z');
    store = new SqlAutomationStore(postgresEngine(pool), { now: () => now });
  });
  afterEach(async () => {
    try {
      await pool?.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  it('persists CRUD and write receipts across instances; filters owners before limits', async () => {
    const [a, replay] = await Promise.all([
      store.write(actor, { ...command, idempotencyKey: 'create' }),
      new SqlAutomationStore(postgresEngine(pool), { now: () => now }).write(actor, {
        ...command,
        idempotencyKey: 'create'
      })
    ]);
    expect(replay.id).toBe(a.id);
    expect(await store.findWrite(actor, 'create')).toEqual(a);
    expect(a.nextDueAt).toBe('2026-09-22T01:00:00.000Z');
    await expect(
      store.write(actor, { ...command, prompt: 'different', idempotencyKey: 'create' })
    ).rejects.toMatchObject({ status: 409 });
    const stranger = { ...actor, userId: 'stranger' };
    await store.write(stranger, command);
    expect(await store.list(actor, 1)).toEqual([a]);
    expect(await store.findWrite(stranger, 'create')).toBeNull();
    await expect(store.get(stranger, a.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.get({ ...actor, tenantId: 'other' }, a.id)).rejects.toMatchObject({
      status: 404
    });
    await expect(store.setEnabled(stranger, a.id, false)).rejects.toMatchObject({ status: 404 });
    const updated = await store.write(
      actor,
      { name: 'renamed', patchFields: ['name'], idempotencyKey: 'rename' },
      a.id
    );
    expect(updated).toMatchObject({
      name: 'renamed',
      prompt: command.prompt,
      enabled: true,
      version: 2,
      permission: 'request_approval'
    });
    expect(updated.definitionDigest).not.toBe(a.definitionDigest);
    await store.write(actor, { prompt: 'next prompt', patchFields: ['prompt'] }, a.id);
    const updateReplay = await store.write(
      actor,
      { name: 'renamed', patchFields: ['name'], idempotencyKey: 'rename' },
      a.id
    );
    expect(updateReplay).toMatchObject({ name: 'renamed', prompt: 'next prompt', version: 3 });
    await expect(store.write(actor, { ...command, agentId: '' })).rejects.toMatchObject({
      code: 'automation_agent_required'
    });
  });
  it('coalesces source changes before the scheduled delivery window', async () => {
    const task = await store.write(actor, {
      ...command,
      targetSessionId: newEntityId(),
      schedule: {
        kind: 'change',
        source: 'sample@1',
        resource: 'owner',
        initialCursor: 'one',
        timezone: 'UTC',
        coalesceMs: 60_000
      }
    });
    expect(await store.observeChange(task, 'two')).toBe(true);
    now = new Date(now.getTime() + 30_000);
    expect(await store.observeChange(task, 'three')).toBe(false);
    expect(await store.claim()).toBeNull();
    now = new Date(now.getTime() + 30_000);
    const occurrence = (await store.claim())!;
    expect(occurrence.input.targetSessionId).toBe(task.targetSessionId);
    expect(await store.finish(occurrence, 'skipped')).toBe(true);
    expect(await store.observeChange(task, 'three')).toBe(false);
    expect(await store.listRuns(actor, task.id)).toHaveLength(1);
  });

  it('atomically retains change observations and keeps routing preferences owner scoped', async () => {
    const task = await store.write(actor, {
      ...command,
      schedule: {
        kind: 'change',
        source: 'memory.document@1',
        resource: 'owner-memory',
        initialCursor: '1'
      }
    });
    expect(task.enabled).toBe(true);
    expect(await store.materializeDue()).toBe(0);
    expect(await store.observeChange(task, '1')).toBe(false);
    const outcomes = await Promise.all([
      store.observeChange(task, '2'),
      new SqlAutomationStore(postgresEngine(pool), { now: () => now }).observeChange(task, '2')
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const paused = await store.setEnabled(actor, task.id, false);
    expect(await store.observeChange(paused, '3')).toBe(false);
    const resumed = await store.setEnabled(actor, task.id, true);
    now = new Date(now.getTime() + 1);
    expect(await store.observeChange(resumed, '3')).toBe(true);
    expect(await store.listRuns(actor, task.id)).toHaveLength(2);
    const routing = await modelRoutingStore({ pool });
    const accountId = newEntityId();
    await routing.save(accountId, {
      mode: 'observe',
      candidates: ['model'],
      revision: 0,
      minimumSavingsRatio: 0.1
    });
    expect((await routing.read(accountId)).mode).toBe('observe');
    expect((await routing.read(newEntityId())).mode).toBe('off');
    await expect(
      routing.save(accountId, {
        mode: 'auto',
        candidates: ['model'],
        revision: 0,
        minimumSavingsRatio: 0.1
      })
    ).rejects.toThrow('conflict');
  });

  it('materializes each instant atomically across schedulers and preserves immutable input', async () => {
    const task = await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    expect(
      (
        await Promise.all([
          store.materializeDue(),
          new SqlAutomationStore(postgresEngine(pool), { now: () => now }).materializeDue()
        ])
      ).reduce((a, b) => a + b, 0)
    ).toBe(1);
    const [occurrence] = await store.listRuns(actor, task.id);
    expect(await store.listRuns(actor, undefined, 1, occurrence!.id)).toMatchObject([
      { id: occurrence!.id, schedule: command.schedule, agentId: command.agentId }
    ]);
    expect(
      await store.listRuns({ ...actor, userId: 'stranger' }, undefined, 1, occurrence!.id)
    ).toEqual([]);
    expect(await store.listRuns({ ...actor, userId: 'stranger' })).toEqual([]);
    await store.write(
      actor,
      { prompt: 'changed after occurrence', patchFields: ['prompt'] },
      task.id
    );
    const claims = await Promise.all([
      store.claim(),
      new SqlAutomationStore(postgresEngine(pool), { now: () => now }).claim()
    ]);
    const work = claims.find((item) => item !== null)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(work.input.prompt).toBe(command.prompt);
    expect(await store.finish(work, 'succeeded')).toBe(false);
    expect(
      await store.savePrepared(work, { releaseId: 'release-one', requestKey: work.run.id })
    ).toBe(true);
    expect(await store.savePrepared(work, { releaseId: 'different' })).toBe(false);
    expect(await store.started(work, 'real-execution-id')).toBe(true);
    const running = (await store.claim())!;
    expect(running.prepared).toEqual({ releaseId: 'release-one', requestKey: work.run.id });
    expect(await store.finish(running, 'succeeded')).toBe(true);
    expect((await store.listRuns(actor))[0]).toMatchObject({
      status: 'succeeded',
      agentExecutionId: 'real-execution-id'
    });
  });

  it('reclaims expired work with a new fence and rejects every stale mutation', async () => {
    await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    await store.materializeDue();
    const abandoned = (await store.claim(1000))!;
    await store.savePrepared(abandoned, { pin: 'immutable' });
    now = new Date(now.getTime() + 1001);
    const recovered = (await new SqlAutomationStore(postgresEngine(pool), {
      now: () => now
    }).claim())!;
    expect(recovered.run.id).toBe(abandoned.run.id);
    expect(recovered.fence).not.toBe(abandoned.fence);
    expect(recovered.prepared).toEqual({ pin: 'immutable' });
    expect(await store.started(abandoned, 'stale')).toBe(false);
    expect(await store.savePrepared(abandoned, { pin: 'changed' })).toBe(false);
    expect(await store.finish(abandoned, 'failed')).toBe(false);
    expect(await store.release(abandoned, 1000)).toBe(false);
    expect(await store.started(recovered, 'recovered-execution')).toBe(true);
    const observing = (await store.claim())!;
    expect(await store.release(observing, 1000)).toBe(true);
    expect(await store.claim()).toBeNull();
    now = new Date(now.getTime() + 1001);
    expect((await store.claim())!.run.status).toBe('running');
  });

  it('pauses unclaimed work, retains ambiguous admissions and does not replay paused backlog', async () => {
    const a = await store.write(actor, command);
    const b = await store.write(actor, { ...command, name: 'another' });
    now = new Date('2026-09-22T01:00:00Z');
    await store.materializeDue();
    const claimed = (await store.claim())!;
    await store.setEnabled(actor, a.id, false);
    await store.delete(actor, b.id);
    const runs = await store.listRuns(actor);
    expect(runs.find((run) => run.taskId === b.id)?.taskName).toBe(b.name);
    expect(runs.find((r) => r.id === claimed.run.id)?.status).toBe('pending');
    expect(runs.filter((r) => r.status === 'skipped')).toHaveLength(1);
    expect(await store.savePrepared(claimed, { releaseId: 'too-late' })).toBe(false);
    await expect(store.get(actor, b.id)).rejects.toMatchObject({ status: 404 });
    now = new Date('2026-09-27T00:00:00Z');
    const resumed = await store.setEnabled(actor, a.id, true);
    expect(resumed.nextDueAt).toBe('2026-09-27T01:00:00.000Z');
    expect(await store.materializeDue()).toBe(0);
    const recovered = (await store.claim())!;
    expect(recovered.run).toMatchObject({
      id: claimed.run.id,
      reason: claimed.run.taskId === a.id ? 'task_paused' : 'task_deleted'
    });
    expect(await store.savePrepared(recovered, { releaseId: 'stale' })).toBe(false);
  });

  it('bounds catch-up per pass without losing missed occurrences and disables one-shots', async () => {
    const daily = await store.write(actor, command);
    const once = await store.write(actor, {
      ...command,
      schedule: { kind: 'once', runAt: '2026-09-22T01:00:00Z' }
    });
    now = new Date('2026-09-25T00:00:00Z');
    expect(await store.materializeDue(1)).toBe(1);
    for (let i = 0; i < 4; i++) await store.materializeDue(1);
    expect((await store.listRuns(actor, daily.id)).map((r) => r.scheduledAt).sort()).toEqual([
      '2026-09-22T01:00:00.000Z',
      '2026-09-23T01:00:00.000Z',
      '2026-09-24T01:00:00.000Z'
    ]);
    expect(await store.get(actor, once.id)).toMatchObject({ enabled: false, nextDueAt: null });
    expect(await store.listRuns(actor, once.id)).toHaveLength(1);
  });

  it('keeps the catch-up cursor when an unrelated field is edited', async () => {
    const task = await store.write(actor, command);
    expect(task.nextDueAt).toBe('2026-09-22T01:00:00.000Z');
    // Three days of downtime: the dispatcher has not caught up before the user edits.
    now = new Date('2026-09-25T00:00:00Z');
    const renamed = await store.write(actor, { name: 'Renamed', patchFields: ['name'] }, task.id);
    expect(renamed.nextDueAt).toBe('2026-09-22T01:00:00.000Z');
    for (let pass = 0; pass < 4; pass++) await store.materializeDue();
    expect((await store.listRuns(actor, task.id)).map((run) => run.scheduledAt).sort()).toEqual([
      '2026-09-22T01:00:00.000Z',
      '2026-09-23T01:00:00.000Z',
      '2026-09-24T01:00:00.000Z'
    ]);
  });

  it('re-anchors the cursor when the schedule itself changes', async () => {
    const task = await store.write(actor, command);
    now = new Date('2026-09-25T00:00:00Z');
    const moved = await store.write(
      actor,
      {
        schedule: { kind: 'daily', time: '10:00', timezone: 'Asia/Shanghai' },
        patchFields: ['schedule']
      },
      task.id
    );
    expect(moved.nextDueAt).toBe('2026-09-25T02:00:00.000Z');
  });

  it('freezes overdue execution inputs across edits and receipt retries', async () => {
    await checkCatchupEdit(store, actor, (value) => {
      now = new Date(value);
    });
  });

  it('keeps an overdue one-shot when only its display timezone changes', async () => {
    await checkOnceZoneEdit(store, actor, (value) => {
      now = new Date(value);
    });
  });

  it('drops obsolete catch-up inputs when a new schedule fires inside their interval', async () => {
    await checkRescheduleAfterEdit(store, actor, (value) => {
      now = new Date(value);
    });
  });

  it('rolls back occurrence creation if schedule advancement fails', async () => {
    const task = await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    await pool.query(
      `CREATE FUNCTION reject_automation_advance() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test advancement failure'; END $$`
    );
    await pool.query(
      'CREATE TRIGGER fail_advance BEFORE UPDATE ON automation_tasks FOR EACH ROW EXECUTE FUNCTION reject_automation_advance()'
    );
    await expect(store.materializeDue()).rejects.toThrow('test advancement failure');
    expect(await store.listRuns(actor)).toEqual([]);
    expect((await store.get(actor, task.id)).nextDueAt).toBe('2026-09-22T01:00:00.000Z');
    await pool.query('DROP TRIGGER fail_advance ON automation_tasks');
    expect(await store.materializeDue()).toBe(1);
  });

  it('recovers an admission whose response was lost without starting a second execution', async () => {
    const task = await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    let executionId: string | null = null;
    let starts = 0;
    let prepares = 0;
    const port: AutomationExecutionPort = {
      prepare: async () => {
        prepares++;
        return { releaseId: 'fixed-release' };
      },
      find: async () => executionId,
      start: async (_work, pin) => {
        expect(pin).toEqual({ releaseId: 'fixed-release' });
        starts++;
        executionId = 'actually-admitted';
        throw new Error('response lost');
      },
      outcome: async () => ({ status: 'succeeded' })
    };
    const dispatcher = new AutomationDispatcher(store, port);
    await expect(dispatcher.runOnce()).rejects.toThrow('仍可恢复');
    expect((await store.listRuns(actor))[0]?.status).toBe('pending');
    await store.write(actor, { prompt: 'new definition', patchFields: ['prompt'] }, task.id);
    now = new Date(now.getTime() + 10_001);
    const recovered = new AutomationDispatcher(
      new SqlAutomationStore(postgresEngine(pool), { now: () => now }),
      port
    );
    await recovered.runOnce();
    expect(starts).toBe(1);
    expect(prepares).toBe(1);
    expect((await store.listRuns(actor))[0]).toMatchObject({
      status: 'succeeded',
      agentExecutionId: 'actually-admitted'
    });
    await dispatcher.close();
    await recovered.close();
  });

  it('drains an admitted operation on close and refuses new work', async () => {
    await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    let unblock!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const port: AutomationExecutionPort = {
      prepare: async () => ({ pin: 'real-release' }),
      find: async () => null,
      start: async () => {
        entered();
        await blocked;
        return 'execution';
      },
      outcome: async () => ({ status: 'running' })
    };
    const dispatcher = new AutomationDispatcher(store, port);
    const running = dispatcher.runOnce();
    expect(dispatcher.runOnce()).toBe(running);
    await started;
    let drained = false;
    const close = dispatcher.close();
    void close.then(() => {
      drained = true;
    });
    expect(dispatcher.close()).toBe(close);
    await expect(dispatcher.runOnce()).rejects.toThrow('自动化调度器已关闭。');
    expect(drained).toBe(false);
    unblock();
    await running;
    await close;
    expect(drained).toBe(true);
    expect((await store.listRuns(actor))[0]?.status).toBe('running');
  });

  it('records actual admission refusal and keeps unknown execution outcomes recoverable', async () => {
    await store.write(actor, command);
    now = new Date('2026-09-22T01:00:00Z');
    let starts = 0;
    const dispatcher = new AutomationDispatcher(store, {
      find: async () => null,
      prepare: async () => {
        throw new AutomationAdmissionRefused('agent_revoked');
      },
      start: async () => {
        starts++;
        return 'should-not-start';
      },
      outcome: async () => null
    });
    await dispatcher.runOnce();
    expect(starts).toBe(0);
    expect((await store.listRuns(actor))[0]).toMatchObject({
      status: 'failed',
      reason: 'agent_revoked',
      agentExecutionId: null
    });
    await dispatcher.close();
  });

  it('coordinates with personal purge and prevents late writes from resurrecting automation data', async () => {
    const task = await store.write(actor, { ...command, idempotencyKey: 'purge' });
    now = new Date('2026-09-22T01:00:00Z');
    await store.materializeDue();
    const claimed = (await store.claim())!;
    const purge = async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const receipt = await postgresTransactionEngine(client).transact((tx) =>
          purgePersonalBusinessData(tx, actor.tenantId, null)
        );
        await client.query('COMMIT');
        return receipt;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
    await expect(purge()).rejects.toThrow('active work');
    expect(await store.get(actor, task.id)).toBeTruthy();
    expect(await store.finish(claimed, 'failed', 'agent_revoked')).toBe(true);
    expect(await purge()).toMatchObject({ status: 'completed' });
    expect(await store.list(actor)).toEqual([]);
    expect(await store.listRuns(actor)).toEqual([]);
    expect(await store.findWrite(actor, 'purge')).toBeNull();
    await expect(store.write(actor, command)).rejects.toThrow();
    expect(await store.list(actor)).toEqual([]);
  });

  it('uses normalized definitions for create replay and ignores fields outside an explicit patch', async () => {
    const initial = {
      ...command,
      schedule: { kind: 'weekly' as const, time: '09:00', weekdays: [1, 0, 1] },
      idempotencyKey: 'canonical'
    };
    const created = await store.write(actor, initial);
    const replay = await store.write(actor, {
      ...initial,
      schedule: { kind: 'weekly', time: '09:00', weekdays: [0, 1], timezone: 'UTC' },
      expectedVersion: 42
    });
    expect(replay.id).toBe(created.id);
    await store.write(
      actor,
      { name: 'new', prompt: 'ignored', patchFields: ['name'], idempotencyKey: 'patch' },
      created.id
    );
    expect(
      await store.write(
        actor,
        { name: 'new', prompt: 'also ignored', patchFields: ['name'], idempotencyKey: 'patch' },
        created.id
      )
    ).toMatchObject({ name: 'new', prompt: command.prompt, version: 2 });
  });

  it('official Cordis disposal waits for a real locked transaction and stops service admission', async () => {
    const root = new Context();
    const fiber = root.plugin(
      createAutomationPlugin({
        store,
        now: () => now,
        tickMs: 60_000,
        execution: {
          prepare: async () => {
            throw new Error('Not due');
          },
          find: async () => null,
          start: async () => {
            throw new Error('Not due');
          },
          outcome: async () => null
        }
      })
    );
    await fiber;
    const host = root.automation;
    const task = await host.write(actor, command);
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await blocker.query('SELECT id FROM automation_tasks WHERE id=$1 FOR UPDATE', [task.id]);
      const operation = host.setEnabled(actor, task.id, false);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
                [pid]
              )
            ).rowCount
        )
        .toBe(1);
      const disposing = fiber.dispose();
      await expect
        .poll(() =>
          host.list(actor).then(
            () => 'open',
            () => 'closed'
          )
        )
        .toBe('closed');
      expect(host.released).toBe(false);
      await blocker.query('COMMIT');
      expect(await operation).toMatchObject({ enabled: false });
      await disposing;
      expect(host.released).toBe(true);
      await expect(host.runOnce()).rejects.toThrow('自动化调度器已关闭。');
      expect((await pool.query('SELECT 1 AS alive')).rows[0]).toEqual({ alive: 1 });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await fiber.dispose();
    }
  });
});
