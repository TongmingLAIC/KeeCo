import { expect, it } from 'vitest';
import { emptyTodoDetails, type PersonalTodo } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { todoLinks } from '../apps/api/src/feishu-todo-links.js';
import {
  compare,
  eligible,
  localPatch,
  localValues,
  readRemote,
  remotePatch,
  restoreLinkPatch,
  taskUrl
} from '../apps/api/src/feishu-todo-merge.js';

const subject = 'ou_owner';
const creator = { id: subject, type: 'user' };
const guid = 'Task_1-A';
const task = {
  guid,
  summary: 'Baseline',
  updated_at: '1786048200000',
  completed_at: '0',
  creator,
  members: [creator]
};
const todo: PersonalTodo = {
  id: newEntityId(),
  title: 'Baseline',
  revision: 7,
  completed: false,
  createdAt: '',
  updatedAt: '',
  details: {
    ...emptyTodoDetails(),
    status: 'in-progress',
    tags: ['work'],
    links: [{ kind: 'url', label: 'task', target: taskUrl(guid) }]
  }
};
const base = localValues(todo);
const date = { kind: 'date' as const, value: '2026-12-31' };
const due = { timestamp: String(Date.parse(date.value)), is_all_day: true };

it('keeps disjoint field edits when resolving a single conflict', () => {
  const local = { ...base, title: 'local', completed: true };
  const remote = { ...base, title: 'remote', due: date };
  expect(compare(local, remote, base).conflicts).toEqual(['title']);
  expect(compare(local, remote, base, { title: 'feishu' })).toEqual({
    conflicts: [],
    merged: { title: 'remote', completed: true, due: date }
  });
  expect(compare(local, remote).conflicts).toEqual(['title', 'completed', 'due']);
  expect(compare(remote, remote, base)).toEqual({ conflicts: [], merged: remote });
});

it('roundtrips UTC dates and exact instants, preserves unrelated fields and refuses unsafe deadline changes', () => {
  const remote = readRemote({ task: { ...task, due } }, guid, subject);
  expect(remote.values.due).toEqual(date);
  expect(remotePatch(remote, base)).toEqual({
    task: { due: { timestamp: '0', is_all_day: false } },
    update_fields: ['due']
  });
  expect(() => remotePatch({ ...remote, reminders: true }, base)).toThrow();
  expect(remotePatch({ ...remote, values: base }, remote.values)).toEqual({
    task: { due },
    update_fields: ['due']
  });
  expect(localPatch(todo, remote.values)).toMatchObject({
    expectedRevision: 7,
    details: { ...todo.details, due: date }
  });
  const datetime = { kind: 'instant' as const, value: '2026-12-31T09:00:00+08:00' };
  const current = { ...todo, details: { ...todo.details!, due: datetime, reminders: [5] } };
  expect(localValues(current).due?.value).toBe('2026-12-31T01:00:00.000Z');
  expect(() => localPatch(current, base)).toThrow();
  expect(remotePatch({ ...remote, values: { ...base, completed: true } }, base)).toEqual({
    task: { completed_at: '0' },
    update_fields: ['completed_at']
  });
});

it('excludes ambiguous, non-canonical and shared links, unknown members and recurring tasks', () => {
  expect(eligible(todo, subject)).toBe(true);
  const link = todo.details!.links[0]!;
  for (const details of [
    { links: [link, link] },
    { links: [{ ...link, target: link.target + '&extra=1' }] },
    { links: [{ ...link, target: link.target.replace('feishu.cn', 'example.test') }] },
    { status: 'cancelled' as const },
    { projectId: newEntityId() }
  ])
    expect(eligible({ ...todo, details: { ...todo.details!, ...details } }, subject)).toBe(false);
  for (const patch of [
    { creator: { ...creator, id: 'ou_other' } },
    { members: undefined },
    { members: [{ ...creator, id: 'ou_other' }] },
    { tasklists: [{ tasklist_guid: 'shared' }] },
    { repeat_rule: 'FREQ=DAILY' },
    { parent_task_guid: 'parent' },
    { guid: 'other' },
    { summary: 'a'.repeat(501) },
    { completed_at: undefined }
  ])
    expect(() => readRemote({ task: { ...task, ...patch } }, guid, subject)).toThrow();
});

it('FS-R009: refuses to replace another task, infer a malformed URL or repair a transferred to-do', () => {
  const details = { ...todo.details!, links: [] };
  for (const target of [taskUrl(guid), taskUrl('other'), taskUrl(guid) + '&extra=1']) {
    const linked = { ...details, links: [{ kind: 'url' as const, label: 'task', target }] };
    expect(restoreLinkPatch({ ...todo, details: linked }, subject, guid)).toBeUndefined();
  }
  const sharing = {
    ownerAccountId: 'other',
    ownerName: 'Other',
    role: 'owner' as const,
    canEdit: true,
    canShare: true,
    canDelete: true,
    members: []
  };
  expect(restoreLinkPatch({ ...todo, details, sharing }, subject, guid)).toBeUndefined();
});

it('rejects reordered writes after disabling a pair and reopening it under a new lease', async () => {
  const credentials = new InMemoryCredentialStore();
  const store = todoLinks(credentials, 'tenant', ['owner']);
  const pair = { todoId: todo.id, guid, identity: 'a'.repeat(64), connectionId: newEntityId() };
  const first = await store.acquire(pair, null);
  await first.beforeWrite();
  await expect(store.acquire(pair, null)).rejects.toThrow();
  expect((await todoLinks(credentials, 'tenant', ['other']).read()).links).toEqual([]);
  await store.disable((await store.read()).links[0]!.id);
  await expect(store.acquire(pair, null)).rejects.toThrow();
  const second = await store.acquire(pair, (await store.read()).generation);
  await expect(first.check()).rejects.toThrow();
  await expect(first.finish('synced', base)).rejects.toThrow();
  await second.finish('synced', base);
  expect((await store.read()).links).toMatchObject([
    { ...pair, base, status: 'synced', background: false }
  ]);
});
