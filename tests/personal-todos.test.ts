import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import { PersonalTodos, registerPersonalTodoRoutes } from '../apps/api/src/personal-todos.js';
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
  const owner = (await ensureTestLocalOwner(db)).ownerId,
    other = newEntityId();
  let actor: string | undefined = owner;
  registerPersonalTodoRoutes(app, {
    service: await PersonalTodos.sqlite(db),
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
  expect((await app.inject('/api/v1/personal-todos')).json().todos).toEqual([]);
  expect((await update(2)).statusCode).toBe(404);
  actor = undefined;
  expect((await create(body)).statusCode).toBe(401);
  await db.close();
  db = await SqliteDatabase.open(join(directory, 'todos.sqlite'));
  const reopened = await PersonalTodos.sqlite(db);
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
