import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  openSqliteAutomationStore,
  SqlAutomationStore,
  AutomationDispatcher,
  automationSessionProjection,
  type AutomationWork,
  type TaskCommand
} from '@keeco/automation';
import type { RunRecord } from '@keeco/agent-runtime';
import { openSqliteAutomationExecutionRecords } from '../packages/execution-plane/src/automation-sqlite.js';
import { newEntityId } from '@keeco/ids';
import { truncateText } from '@keeco/contracts/utf8';

const LONE_SURROGATE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

it('persists owner-scoped commands and missed occurrences, fences recovery and preserves frozen input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-contract-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-10-01T00:00:00Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const command: TaskCommand = {
    name: 'Catch up',
    prompt: 'Original',
    agentId: newEntityId(),
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
    idempotencyKey: 'save'
  };
  let store = await openSqliteAutomationStore(db, { now: () => now });
  try {
    const [task, replay] = await Promise.all([
      store.write(actor, command),
      store.write(actor, command)
    ]);
    expect(replay).toEqual(task);
    await expect(store.write(actor, { ...command, prompt: 'changed' })).rejects.toMatchObject({
      code: 'automation_idempotency_conflict'
    });
    await expect(store.get({ ...actor, userId: newEntityId() }, task.id)).rejects.toMatchObject({
      status: 404
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    store = await openSqliteAutomationStore(db, { now: () => now });
    expect(await store.get(actor, task.id)).toEqual(task);
    now = new Date('2026-10-03T01:00:00Z');
    for (let i = 0; i < 3; i++)
      expect(
        (await Promise.all([store.materializeDue(), store.materializeDue()])).reduce(
          (a, b) => a + b,
          0
        )
      ).toBe(i === 0 ? 2 : i === 1 ? 1 : 0);
    expect((await store.listRuns(actor)).map((r) => r.scheduledAt).sort()).toEqual([
      '2026-10-01T01:00:00.000Z',
      '2026-10-02T01:00:00.000Z',
      '2026-10-03T01:00:00.000Z'
    ]);
    await store.write(actor, { prompt: 'Next only', patchFields: ['prompt'] }, task.id);
    const first = await store.claim(1000);
    expect(first?.input.prompt).toBe('Original');
    expect(await store.listRuns(actor, undefined, 1, first!.run.id)).toMatchObject([
      { id: first!.run.id, schedule: command.schedule, agentId: command.agentId }
    ]);
    expect(
      await store.listRuns({ ...actor, userId: newEntityId() }, undefined, 1, first!.run.id)
    ).toEqual([]);
    expect(await store.finish(first!, 'succeeded')).toBe(false);
    expect(await store.savePrepared(first!, { seal: 'immutable' })).toBe(true);
    expect(await store.savePrepared(first!, { seal: 'changed' })).toBe(false);
    now = new Date(now.getTime() + 1001);
    const recovered = await store.claim(1000);
    expect(recovered?.run.id).toBe(first?.run.id);
    expect(recovered?.prepared).toEqual({ seal: 'immutable' });
    expect(await store.started(first!, newEntityId())).toBe(false);
    expect(await store.started(recovered!, newEntityId())).toBe(true);
    await store.setEnabled(actor, task.id, false);
    const running = await store.claim(1000);
    expect(running?.run.id).toBe(first?.run.id);
    expect(await store.finish(running!, 'succeeded')).toBe(true);
    await store.setEnabled(actor, task.id, false);
    expect((await store.listRuns(actor)).filter((r) => r.status === 'skipped')).toHaveLength(2);
    expect(await store.listRuns({ ...actor, tenantId: newEntityId() })).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses a persisted prepared handoff after a lost admission response and cancels without stealing a lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-dispatch-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-10-01T00:00:00Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const store = await openSqliteAutomationStore(db, { now: () => now });
  let started = 0;
  let lost = true;
  const admitted = new Map<string, string>();
  const execution = {
    prepare: async () => ({ sealed: true }),
    find: async (work: { run: { id: string } }) => admitted.get(work.run.id) ?? null,
    start: async (work: { run: { id: string } }) => {
      started++;
      const id = newEntityId();
      admitted.set(work.run.id, id);
      if (lost) {
        lost = false;
        throw new Error('lost response');
      }
      return id;
    },
    outcome: async () => ({ status: 'succeeded' as const })
  };
  const dispatcher = new AutomationDispatcher(store, execution, { batchSize: 1, retryMs: 1 });
  try {
    const task = await store.write(actor, {
      name: 'Once',
      prompt: 'One',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-10-01T00:01:00Z' }
    });
    now = new Date('2026-10-01T00:01:00Z');
    await expect(dispatcher.runOnce()).rejects.toThrow();
    now = new Date(now.getTime() + 2);
    await dispatcher.runOnce();
    await dispatcher.runOnce();
    expect(started).toBe(1);
    expect((await store.listRuns(actor, task.id))[0]?.status).toBe('succeeded');
    await store.delete(actor, task.id);
    expect((await store.listRuns(actor, task.id))[0]?.taskName).toBe(task.name);
    await expect(store.get(actor, task.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    await dispatcher.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('orders listRuns by createdAt DESC, id DESC across limit and task filters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-list-runs-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-10-01T00:00:00.000Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const store = await openSqliteAutomationStore(db, { now: () => now });
  try {
    const t1 = await store.write(actor, {
      name: 'Task 1',
      prompt: 'Run 1',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    const t2 = await store.write(actor, {
      name: 'Task 2',
      prompt: 'Run 2',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    now = new Date('2026-10-02T02:00:00.000Z');
    await store.materializeDue();
    now = new Date('2026-10-03T02:00:00.000Z');
    await store.materializeDue();
    const all = await store.listRuns(actor);
    expect(all).toHaveLength(4);
    for (let i = 1; i < all.length; i++) {
      const cmp =
        all[i - 1]!.createdAt.localeCompare(all[i]!.createdAt) ||
        all[i - 1]!.id.localeCompare(all[i]!.id);
      expect(cmp).toBeGreaterThan(0);
    }
    expect(await store.listRuns(actor, undefined, 2)).toEqual(all.slice(0, 2));
    expect((await store.listRuns(actor, t1.id, 1))[0]?.taskId).toBe(t1.id);
    expect((await store.listRuns(actor, t2.id, 1))[0]?.taskId).toBe(t2.id);

    // Another owner's run in the same tenant stays out of the page.
    await db.query(
      `INSERT INTO automation_runs(id, tenant_id, owner_user_id, task_id, status, scheduled_at,
        input, fence, attempts, available_at, created_at)
        SELECT 'other-owner', tenant_id, ?, task_id, status, '2026-10-05T00:00:00.000Z', input,
          fence, attempts, available_at, '2026-10-05T00:00:00.000Z'
          FROM automation_runs WHERE id=?`,
      [newEntityId(), all[0]!.id]
    );
    const newest = all[0]!;
    expect((await store.listRuns(actor, undefined, 2)).map((r) => r.id)).toEqual([
      all[0]!.id,
      all[1]!.id
    ]);
    expect((await store.listRuns(actor, '', 2)).map((r) => r.id)).toEqual([all[0]!.id, all[1]!.id]);
    expect((await store.listRuns(actor, undefined, 1, newest.id)).map((r) => r.id)).toEqual([
      newest.id
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('shows the frozen task name for legacy prompt titles and preserves renamed sessions', () => {
  const prompt = '本期工作'.repeat(40);
  const row = {
    task_name: '工程简报',
    scheduled_at: '2026-11-17T11:30:00.000Z',
    entry_prompt: prompt,
    title: truncateText(prompt, 120),
    title_source: null
  };
  expect(automationSessionProjection(row)).toEqual({
    scheduledTask: true,
    scheduledAt: row.scheduled_at,
    title: row.task_name
  });
  expect(automationSessionProjection({ ...row, title_source: 'manual' })).toEqual({
    scheduledTask: true,
    scheduledAt: row.scheduled_at
  });
  expect(automationSessionProjection({ ...row, title: '我的标题' })).toEqual({
    scheduledTask: true,
    scheduledAt: row.scheduled_at
  });
});

it('never yields a title ending in a lone surrogate when an emoji straddles the limit', () => {
  const prefix = '进展'.repeat(59) + 'x';
  const row = {
    task_name: `${prefix}🚀定时任务`,
    scheduled_at: '2026-11-17T11:30:00.000Z',
    entry_prompt: `${prefix}🚀以及后续内容`,
    title: truncateText(`${prefix}🚀以及后续内容`, 120),
    title_source: null
  };
  expect(automationSessionProjection(row)).toEqual({
    scheduledTask: true,
    scheduledAt: row.scheduled_at,
    title: prefix
  });
  expect(LONE_SURROGATE.test(row.title)).toBe(false);
});

it('coalesces change observations before the durable availability window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-changes-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    let now = new Date('2026-12-02T01:00:00Z');
    const store = await openSqliteAutomationStore(db, { now: () => now });
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const task = await store.write(actor, {
      enabled: true,
      name: 'Changes',
      prompt: 'Report',
      agentId: newEntityId(),
      targetSessionId: newEntityId(),
      schedule: {
        kind: 'change',
        timezone: 'UTC',
        source: 'sample',
        resource: 'owner',
        coalesceMs: 90_000
      }
    });
    expect(await store.observeChange(task, 'initial')).toBe(false);
    expect(await store.observeChange(task, 'first')).toBe(true);
    now = new Date(now.getTime() + 30_000);
    expect(await store.observeChange(task, 'last')).toBe(false);
    expect(await store.claim()).toBeNull();
    now = new Date(now.getTime() + 60_000);
    const run = (await store.claim())!;
    expect(run.input.targetSessionId).toBe(task.targetSessionId);
    expect(await store.savePrepared(run, { sealed: true })).toBe(true);
    expect(await store.started(run, newEntityId())).toBe(true);
    const executing = (await store.claim())!;
    expect(await store.finish(executing, 'succeeded')).toBe(true);
    expect(await store.observeChange(task, 'last')).toBe(false);
    expect(await store.listRuns(actor)).toHaveLength(1);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('converts recorded executions in place and keeps one native Run per occurrence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-executions-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.migrate('automation-executions', 1, [
      {
        sql: 'CREATE TABLE automation_executions(occurrence_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,record TEXT NOT NULL)'
      }
    ]);
    const legacy = JSON.stringify({
      id: 'exe-1',
      tenantId: 't',
      ownerUserId: 'u',
      nativeRunId: 'run-1',
      workspaceId: 'w',
      agent: { agentId: 'a', revisionId: 'r', installationId: 'i' },
      triggerId: 'task',
      triggerKind: 'schedule',
      createdAt: '2026-10-01T00:00:00.000Z'
    });
    await db.transaction([
      { sql: 'INSERT INTO automation_executions VALUES(?,?,?)', params: ['occ-1', 't', legacy] },
      { sql: 'INSERT INTO automation_executions VALUES(?,?,?)', params: ['occ-2', 't', '{"id":'] }
    ]);
    const records = await openSqliteAutomationExecutionRecords(db);
    expect(await records.get('t', 'occ-1')).toEqual({
      id: 'exe-1',
      tenantId: 't',
      ownerUserId: 'u',
      nativeRunId: 'run-1',
      workspaceId: 'w'
    });
    expect(await records.get('other', 'occ-1')).toBeNull();
    expect(await records.get('t', 'occ-2')).toBeNull();
    expect(
      (
        await db.query(
          "SELECT native_run_id AS run, owner_user_id AS owner, agent_id AS agent FROM automation_executions WHERE occurrence_id='occ-1'"
        )
      ).rows
    ).toEqual([{ run: 'run-1', owner: 'u', agent: 'a' }]);
    expect(
      (await db.query('SELECT record FROM automation_executions_v1 ORDER BY occurrence_id')).rows
    ).toEqual([{ record: legacy }, { record: '{"id":' }]);

    const work = (id: string) =>
      ({
        run: { id, tenantId: 't', ownerUserId: 'u', taskId: 'task' },
        input: {}
      }) as AutomationWork;
    const run = {
      id: 'run-3',
      tenantId: 't',
      workspaceId: 'w',
      createdAt: new Date('2026-10-02T00:00:00.000Z')
    } as unknown as RunRecord;
    const [first, replay] = await Promise.all([
      records.record(work('occ-3'), run, null),
      records.record(work('occ-3'), run, null)
    ]);
    expect(replay).toBe(first);
    expect(await records.get('t', 'occ-3')).toMatchObject({ id: first, nativeRunId: 'run-3' });
    await expect(records.record(work('occ-3'), { ...run, id: 'run-4' }, null)).rejects.toThrow(
      'Automation execution identity conflict'
    );
    await expect(records.record(work('occ-2'), run, null)).rejects.toThrow(
      'Automation execution identity conflict'
    );
    await expect(records.record(work('occ-1'), { ...run, id: 'run-1' }, null)).resolves.toBe(
      'exe-1'
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects cross-scope lease mutations across savePrepared, started, release, and finish', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-scope-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-10-01T00:00:00Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const unscoped = await openSqliteAutomationStore(db, { now: () => now });
  const baseEngine = sqliteEngine(db);
  const scopeA = new SqlAutomationStore(
    { ...baseEngine, executionScope: 'scope-a' },
    { now: () => now }
  );
  const scopeB = new SqlAutomationStore(
    { ...baseEngine, executionScope: 'scope-b' },
    { now: () => now }
  );
  try {
    await scopeA.write(actor, {
      name: 'Scoped task',
      prompt: 'Run in scope-a',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
    });
    now = new Date('2026-10-01T02:00:00Z');
    expect(await scopeA.materializeDue()).toBe(1);
    const work = await scopeA.claim(10_000);
    expect(work).not.toBeNull();

    // Foreign scoped store and unscoped store must not mutate scope-a's leased pending run.
    for (const foreign of [scopeB, unscoped]) {
      expect(await foreign.savePrepared(work!, { seal: 'hijacked' })).toBe(false);
      expect(await foreign.release(work!, 5_000)).toBe(false);
      expect(await foreign.finish(work!, 'failed', 'hijacked')).toBe(false);
    }

    // Owning scope can seal prepared handoff; foreign scopes still cannot start it.
    expect(await scopeA.savePrepared(work!, { seal: 'legit' })).toBe(true);
    for (const foreign of [scopeB, unscoped]) {
      expect(await foreign.started(work!, newEntityId())).toBe(false);
    }

    // Owning scope starts and re-claims the running occurrence; foreign scopes cannot finish or release it.
    expect(await scopeA.started(work!, newEntityId())).toBe(true);
    const running = await scopeA.claim(10_000);
    expect(running?.run.id).toBe(work!.run.id);
    for (const foreign of [scopeB, unscoped]) {
      expect(await foreign.release(running!, 5_000)).toBe(false);
      expect(await foreign.finish(running!, 'succeeded')).toBe(false);
      expect(await foreign.finish(running!, 'failed', 'hijacked')).toBe(false);
    }

    expect(await scopeA.finish(running!, 'succeeded')).toBe(true);
    expect((await scopeA.listRuns(actor, undefined, 1, running!.run.id))[0]?.status).toBe(
      'succeeded'
    );

    // Reverse direction: a scoped store must not mutate an unscoped (NULL execution_scope) run.
    await unscoped.write(actor, {
      name: 'Unscoped task',
      prompt: 'Run unscoped',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '11:00', timezone: 'Asia/Shanghai' }
    });
    now = new Date('2026-10-01T04:00:00Z');
    expect(await unscoped.materializeDue()).toBe(1);
    const unscopedWork = await unscoped.claim(10_000);
    expect(unscopedWork).not.toBeNull();
    expect(await scopeA.savePrepared(unscopedWork!, { seal: 'hijacked' })).toBe(false);
    expect(await scopeA.release(unscopedWork!, 5_000)).toBe(false);
    expect(await scopeA.finish(unscopedWork!, 'failed', 'hijacked')).toBe(false);
    expect(await unscoped.savePrepared(unscopedWork!, { seal: 'ok' })).toBe(true);
    expect(await scopeA.started(unscopedWork!, newEntityId())).toBe(false);
    expect(await unscoped.started(unscopedWork!, newEntityId())).toBe(true);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
