import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  SqliteAutomationStore,
  AutomationDispatcher,
  automationSessionProjection,
  type TaskCommand
} from '@keeco/automation';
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
  let store = await SqliteAutomationStore.open(db, { now: () => now });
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
    store = await SqliteAutomationStore.open(db, { now: () => now });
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
  const store = await SqliteAutomationStore.open(db, { now: () => now });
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
