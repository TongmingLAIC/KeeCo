import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import {
  emptyTodoDetails,
  type PersonalTodo,
  type ReadBack,
  type ResultCoverage
} from '@keeco/contracts';
import { personalTodoTools } from '@keeco/plugins/todos';
import { registerPersonalTodoRoutes } from '../apps/api/src/personal-todos.js';
import { expectDeclared } from './helpers/declared-output.js';
import { openLocalTodos } from './helpers/local-todos.js';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.reverse()) await close();
  cleanups.length = 0;
});
it('persists account-owned tasks, replays creates, checks revisions and refuses other accounts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-todos-test-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(directory, 'todos.sqlite'));
  cleanups.push(() => db.close());
  const app = Fastify();
  cleanups.push(() => app.close());
  const identity = await ensureTestLocalOwner(db);
  const owner = identity.ownerId,
    other = newEntityId();
  let actor: string | undefined = owner;
  const { service, invocation, close } = await openLocalTodos(db, identity);
  registerPersonalTodoRoutes(app, {
    service,
    invocation: () => invocation,
    subjectId: () => actor
  });
  const create = (body: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/personal-todos', payload: body });
  const body = { title: '准备周会', commandKey: 'create-one' };
  const [first, duplicate] = await Promise.all([create(body), create(body)]);
  expect(first.statusCode).toBe(200);
  const task = first.json().todo;
  expect(isEntityId(task.id)).toBe(true);
  expect(duplicate.json().todo.id).toBe(task.id);
  expect((await create({ ...body, title: '另一项' })).statusCode).toBe(409);
  expect((await create({ ...body, accountId: other })).statusCode).toBe(400);
  const update = (revision: number, title = task.title, completed = true) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/personal-todos/${task.id}`,
      payload: { title, completed, expectedRevision: revision }
    });
  expect((await update(1)).json().todo).toMatchObject({ completed: true, revision: 2 });
  expect((await update(1)).statusCode).toBe(200);
  expect((await update(1, '覆盖旧内容')).statusCode).toBe(409);
  actor = other;
  expect((await app.inject('/api/v1/personal-todos')).statusCode).toBe(403);
  expect((await update(2)).statusCode).toBe(403);
  actor = undefined;
  expect((await create(body)).statusCode).toBe(401);
  await close();
  await db.close();
  db = await SqliteDatabase.open(join(directory, 'todos.sqlite'));
  const { todos: reopened } = await openLocalTodos(db, identity);
  expect((await reopened.list(owner)).todos).toEqual([
    expect.objectContaining({ id: task.id, completed: true })
  ]);
  await reopened.update(owner, task.id, {
    title: '准备下周周会',
    completed: false,
    expectedRevision: 2
  });
  expect((await reopened.list(owner)).todos[0]).toMatchObject({ completed: false, revision: 3 });
});

it('declares what each todo operation returns and how many entries exist', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-todo-tools-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'todos.sqlite'));
  cleanups.push(() => db.close());
  const identity = await ensureTestLocalOwner(db);
  const owner = identity.ownerId;
  const { service, invocation } = await openLocalTodos(db, identity);
  const tools = personalTodoTools(
    () => service,
    async () => ({ ownerId: owner, invocation: invocation as never })
  );
  let calls = 0;
  const run = async (id: string, input: Record<string, unknown>) => {
    const tool = tools.find((entry) => entry.id === id)!;
    const callId = `call-${++calls}`;
    const result = await tool.run(input, { id: 'run' } as never, undefined, {
      callId,
      native: { runId: 'run', callId: `tool:${callId}` }
    } as never);
    expectDeclared(tool, result);
    return result as {
      todo: PersonalTodo;
      todos: (PersonalTodo & { changed: string[] })[];
      readBack: ReadBack;
      coverage: ResultCoverage;
      nextCursor?: string;
    };
  };
  const { todo } = await run('todos.create', {
    title: '准备周会',
    details: { ...emptyTodoDetails(), priority: 'high', due: { kind: 'date', value: '2026-12-24' } }
  });
  for (let index = 0; index < 50; index++) await run('todos.create', { title: `事项 ${index}` });
  const page = await run('todos.read', {});
  expect(page.coverage).toEqual({ total: 51, returned: 50 });
  expect((await run('todos.read', { cursor: page.nextCursor })).coverage).toEqual({
    total: 51,
    returned: 1
  });
  const others = page.todos.slice(0, 2);
  const change = (entry: PersonalTodo, fields: Record<string, unknown>) => ({
    id: entry.id,
    title: entry.title,
    expectedRevision: entry.revision,
    ...fields
  });
  const updates = [
    change(todo, { title: '准备下周周会', completed: true, comment: '改到下周' }),
    change(others[0]!, { details: { due: { kind: 'date', value: '2026-12-25' } } }),
    change(others[1]!, { details: { status: 'completed' } })
  ];
  const updated = await run('todos.update', { updates });
  expect(updated).toMatchObject({
    todos: [
      {
        title: '准备下周周会',
        completed: true,
        details: { priority: 'high', due: { value: '2026-12-24' } },
        changed: ['title', 'completed', 'details.status']
      },
      { completed: false, revision: 2, changed: ['details.due'] },
      { completed: true, changed: ['completed', 'details.status'] }
    ],
    readBack: { unexpected: [] }
  });
  calls -= 1;
  expect((await run('todos.update', { updates })).todos.map(({ revision }) => revision)).toEqual([
    2, 2, 2
  ]);

  const [third, fourth] = [page.todos[2]!, page.todos[3]!];
  await expect(
    run('todos.update', {
      updates: [
        change(third, { completed: true }),
        change({ ...others[0]!, title: '旧版本' }, { completed: true }),
        change(fourth, { details: { reminders: [10] } })
      ]
    })
  ).rejects.toThrow(/没有写入任何修改。旧版本（.+已发生变化.+；事项 .+提醒和重复需要截止时间/);
  expect((await run('todos.read', {})).todos.find(({ id }) => id === third.id)).toMatchObject({
    completed: false,
    revision: 1
  });

  const daily = {
    ...emptyTodoDetails(),
    due: { kind: 'date', value: '2026-12-24' },
    recurrence: { frequency: 'daily', interval: 1, weekdays: [], until: null, count: null }
  };
  const first = (await run('todos.create', { title: '日报', details: daily })).todo;
  const [done] = (await run('todos.update', { updates: [change(first, { completed: true })] }))
    .todos;
  const next = (await run('todos.read', {})).todos.find(({ title }) => title === '日报')!;
  expect(next.id).not.toBe(first.id);
  await expect(
    run('todos.update', {
      updates: [
        change(done!, { title: '每日日报', repeatScope: 'future' }),
        change(next, { details: { priority: 'high' } })
      ]
    })
  ).rejects.toThrow('同一重复待办');

  const [once] = (
    await run('todos.update', {
      updates: [change(next, { repeatScope: 'this', details: { recurrence: null } })]
    })
  ).todos;
  const complete = { updates: [change(once!, { completed: true })] };
  const receipt = await run('todos.update', complete);
  expect(receipt.todos[0]).toMatchObject({ inSeries: true, details: { recurrence: null } });
  expect(tools.find((tool) => tool.id === 'todos.update')!.settles!(complete, receipt)).toBe(false);

  expect(
    await run('todos.delete', { id: todo.id, expectedRevision: updated.todos[0]!.revision })
  ).toMatchObject({ deleted: true, id: todo.id });
});

it('filters running sessions through the live ledger while preserving membership and pagination', async () => {
  const { openSqliteSessionStore } = await import('@keeco/session');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-running-home-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
  cleanups.push(() => db.close());
  const sessions = await openSqliteSessionStore(db);
  // Minimal run-ledger fixture: this checks the listing projection, not agent execution.
  await db.query(
    'CREATE TABLE agent_runs(id TEXT, session_id TEXT, tenant_id TEXT, run_role TEXT, parent_run_id TEXT, status TEXT)'
  );
  const owner = (await ensureTestLocalOwner(db)).ownerId,
    other = newEntityId(),
    tenant = newEntityId(),
    workspace = newEntityId();
  const scope = { tenantId: tenant, workspaceId: workspace };
  const visible: string[] = [];
  for (const [status, user] of [
    ['running', owner],
    ['running', owner],
    ['completed', owner],
    ['running', other],
    ['pending', owner]
  ]) {
    const id = newEntityId();
    await sessions.createSession({
      sessionId: id,
      ...scope,
      ownerType: 'human',
      ownerId: user!,
      title: status!,
      now: new Date()
    });
    await db.query('INSERT INTO agent_runs VALUES(?,?,?,?,?,?)', [
      newEntityId(),
      id,
      tenant,
      'root',
      null,
      status!
    ]);
    if (status === 'running' && user === owner) visible.push(id);
  }
  const first = await sessions.listSessions(scope, owner, { runningOnly: true, limit: 1 });
  expect(first.sessions).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await sessions.listSessions(scope, owner, {
    runningOnly: true,
    limit: 1,
    cursor: first.nextCursor!
  });
  expect([...first.sessions, ...second.sessions].map((item) => item.id).sort()).toEqual(
    visible.sort()
  );
  expect(second.nextCursor).toBeNull();
});
