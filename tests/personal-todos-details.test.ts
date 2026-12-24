import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteDatabase } from '@keeco/storage';
import { emptyTodoDetails, nextTodoOccurrence, todoWallToInstant } from '@keeco/contracts';
import { newEntityId, isEntityId } from '@keeco/ids';
import { NotificationService } from '@keeco/plugins/notifications';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteNotificationStore } from './helpers/local-stores.js';
import { openLocalTodos } from './helpers/local-todos.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-todo-details-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, 'owner.sqlite'));
  cleanup.push(() => db.close());
  const identity = await ensureTestLocalOwner(db);
  const notifications = new NotificationService(await openSqliteNotificationStore(db));
  const { todos, kernel, state, close } = await openLocalTodos(db, identity, { notifications });
  cleanup.push(close);
  return {
    db,
    owner: identity.ownerId,
    service: todos,
    kernel,
    state,
    notifications: async () =>
      (await notifications.list(identity.tenantId, identity.userId, 20)).data
  };
}
describe('complete todo persistence', () => {
  it('plans reminders with the to-do and delivers each once', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-05T09:00:00Z'), toFake: ['Date'] });
    const { db, owner, service, kernel, notifications, state } = await fixture();
    const sent = async (at: string) => {
      vi.setSystemTime(new Date(at));
      await kernel.jobs.runDue();
      expect(state.failures).toEqual([]);
      return (await notifications()).map(({ title }) => title).sort();
    };
    const create = (title: string, reminders: number[]) =>
      service.create(owner, {
        title,
        commandKey: title,
        details: {
          ...emptyTodoDetails(),
          due: { kind: 'instant', value: '2026-11-05T10:00:00.000Z' },
          reminders
        }
      });
    const [both, moved, removed] = [
      await create('两次', [30, 0]),
      await create('改期', [30]),
      await create('删除', [30])
    ];
    // What an earlier version stored has no plan until the daily job makes one.
    await create('旧数据', [30]);
    await db.query("DELETE FROM kernel_plugin_jobs WHERE plan_key LIKE 'reminder:%'");
    expect(await sent('2026-11-05T09:29:00Z')).toEqual([]);
    await service.update(owner, moved.id, {
      title: moved.title,
      completed: false,
      expectedRevision: 1,
      details: { ...moved.details!, due: { kind: 'instant', value: '2026-11-05T12:00:00.000Z' } }
    });
    await service.remove(owner, removed.id, 1);
    expect(await sent('2026-11-05T09:31:00Z')).toEqual(['两次', '旧数据']);
    expect(await sent('2026-11-05T09:32:00Z')).toEqual(['两次', '旧数据']);
    await service.update(owner, both.id, {
      title: both.title,
      completed: true,
      expectedRevision: 1
    });
    expect(await sent('2026-11-05T10:01:00Z')).toEqual(['两次', '旧数据']);
    expect(await sent('2026-11-05T11:30:00Z')).toEqual(['两次', '改期', '旧数据']);
    const keys = (await db.query('SELECT source_key FROM app_notifications')).rows;
    expect(keys).toContainEqual({ source_key: `todo:${both.id}:2026-11-05T10:00:00.000Z:30` });
  });
  it('reads a row stored before to-dos had details', async () => {
    const { db, owner, service } = await fixture();
    const id = newEntityId();
    const at = '2026-11-24T00:00:00.000Z';
    await db.query(
      `INSERT INTO personal_todos(id, owner_id, title, completed, revision, command_key, initial_title, created_at, updated_at)
       VALUES(?, ?, '旧待办', 0, 1, 'old', '旧待办', ?, ?)`,
      [id, owner, at, at]
    );
    const todo = await service.get(owner, id);
    expect(todo).toMatchObject({ details: emptyTodoDetails(), activity: [] });
    expect(todo.series).toBeUndefined();
  });
  it('replays an update with newly allocated subtasks after a lost response', async () => {
    const { owner, service } = await fixture();
    const todo = await service.create(owner, { title: '待办', commandKey: 'lost-update' });
    const body = {
      title: todo.title,
      completed: false,
      expectedRevision: 1,
      details: { ...todo.details!, subtasks: [{ title: '新增子项', completed: false }] }
    };
    const saved = await service.update(owner, todo.id, body);
    expect(await service.update(owner, todo.id, body)).toEqual(saved);
    await expect(
      service.update(owner, todo.id, { ...body, title: '不同重试' })
    ).rejects.toMatchObject({ status: 409 });
  });
  it('updates existing future occurrences without changing completed history', async () => {
    const { owner, service } = await fixture();
    const details = {
      ...emptyTodoDetails(),
      due: { kind: 'date' as const, value: '2026-11-05' },
      recurrence: { frequency: 'daily' as const, interval: 1, weekdays: [], until: null, count: 4 }
    };
    const first = await service.create(owner, { title: '例行', commandKey: 'future', details });
    const done = await service.update(owner, first.id, {
      title: first.title,
      completed: true,
      expectedRevision: 1
    });
    const second = await service.get(owner, done.series!.nextId!);
    const secondDone = await service.update(owner, second.id, {
      title: second.title,
      completed: true,
      expectedRevision: 1
    });
    const thirdId = secondDone.series!.nextId!;
    await service.update(owner, done.id, {
      title: '例行更新',
      completed: true,
      expectedRevision: done.revision,
      details: { ...done.details!, description: '新范围', priority: 'high' },
      repeatScope: 'future'
    });
    expect((await service.get(owner, second.id)).title).toBe('例行');
    const third = await service.get(owner, thirdId);
    expect(third).toMatchObject({
      title: '例行更新',
      details: { description: '新范围', priority: 'high', due: { value: '2026-11-07' } }
    });
    await service.update(owner, third.id, {
      title: third.title,
      completed: false,
      expectedRevision: third.revision,
      details: { ...third.details!, description: '仅这次' },
      repeatScope: 'this'
    });
    const edited = await service.get(owner, third.id);
    const completed = await service.update(owner, third.id, {
      title: edited.title,
      completed: true,
      expectedRevision: edited.revision
    });
    expect((await service.get(owner, completed.series!.nextId!)).details!.description).toBe(
      '新范围'
    );
  });
  it('persists all details, assigns child identities and protects retry intent', async () => {
    const { owner, service } = await fixture();
    const details = {
      ...emptyTodoDetails(),
      description: '讨论范围',
      tags: ['沟通'],
      subtasks: [{ title: '资料', completed: false }],
      due: { kind: 'date' as const, value: '2026-11-06' },
      reminders: [30, 0]
    };
    const command = { title: 'Skill Graph', commandKey: 'create', details };
    const first = await service.create(owner, command);
    expect(isEntityId(first.details!.subtasks[0]!.id!)).toBe(true);
    expect((await service.create(owner, command)).id).toBe(first.id);
    await expect(
      service.create(owner, { ...command, details: { ...details, description: '不同内容' } })
    ).rejects.toMatchObject({ status: 409 });
    expect((await service.get(owner, first.id)).details).toMatchObject(details);
    await expect(service.get(newEntityId(), first.id)).rejects.toMatchObject({ status: 403 });
    const changed = await service.update(owner, first.id, {
      title: first.title,
      completed: false,
      expectedRevision: 1,
      details: { ...first.details!, priority: 'high' }
    });
    await expect(
      service.update(owner, first.id, { title: '覆盖', completed: false, expectedRevision: 1 })
    ).rejects.toMatchObject({ status: 409 });
    await service.remove(owner, first.id, changed.revision);
    expect((await service.list(owner)).todos).toEqual([]);
    await expect(service.create(owner, command)).rejects.toMatchObject({ status: 410 });
  });
  it('commits completion and next recurrence atomically and does not duplicate on reopen', async () => {
    const { owner, service } = await fixture();
    const details = {
      ...emptyTodoDetails(),
      due: { kind: 'date' as const, value: '2026-01-31' },
      recurrence: {
        frequency: 'monthly' as const,
        interval: 1,
        weekdays: [],
        until: null,
        count: 3
      }
    };
    const todo = await service.create(owner, { title: '月末', commandKey: 'monthly', details });
    const complete = await service.update(owner, todo.id, {
      title: todo.title,
      completed: true,
      expectedRevision: 1
    });
    const next = await service.get(owner, complete.series!.nextId!);
    expect(next.details!.due!.value).toBe('2026-02-28');
    const completedNext = await service.update(owner, next.id, {
      title: next.title,
      completed: true,
      expectedRevision: 1
    });
    expect((await service.get(owner, completedNext.series!.nextId!)).details!.due!.value).toBe(
      '2026-03-31'
    );
    const reopen = await service.update(owner, todo.id, {
      title: todo.title,
      completed: false,
      expectedRevision: complete.revision
    });
    await service.update(owner, todo.id, {
      title: todo.title,
      completed: true,
      expectedRevision: reopen.revision
    });
    expect((await service.list(owner)).todos).toHaveLength(3);
  });
  it('stores comments with exactly one activity per command and rejects changed replay', async () => {
    const { owner, service } = await fixture();
    const todo = await service.create(owner, { title: '讨论', commandKey: 'one' });
    const input = {
      title: todo.title,
      completed: false,
      expectedRevision: 1,
      comment: { text: '已确认', commandKey: 'comment' }
    };
    await service.update(owner, todo.id, input);
    const replay = await service.update(owner, todo.id, input);
    expect(replay.activity!.filter((e) => e.kind === 'comment')).toHaveLength(1);
    await expect(
      service.update(owner, todo.id, { ...input, comment: { ...input.comment, text: '改写' } })
    ).rejects.toMatchObject({ status: 409 });
  });
});
it('preserves wall-clock times across daylight savings and rejects nonexistent input', () => {
  expect(todoWallToInstant('2026-03-08T02:30', 'America/New_York')).toBeNull();
  const d = {
    ...emptyTodoDetails('America/New_York'),
    due: { kind: 'instant' as const, value: '2026-03-07T14:00:00.000Z' },
    recurrence: { frequency: 'daily' as const, interval: 1, weekdays: [], until: null, count: null }
  };
  expect(nextTodoOccurrence(d, 0)!.due!.value).toBe('2026-03-08T13:00:00.000Z');
});
