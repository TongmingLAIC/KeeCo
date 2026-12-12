import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { PersonalTodos, type TodoAdmission } from '@keeco/plugins/todos';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

// Factory/admission protocol and real persistence only. This callback is not a PG
// application-policy transaction fence and does not establish online-Web readiness.
it('passes the original invocation into PostgreSQL todo admission and denies writes after revocation', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `todos_admission_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const reopened = createPool(database, () => {});
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
  });
  try {
    await migrateTestSchema(pool, schema);
    const registered = await accounts.register({
      email: 'todo-admission@example.test',
      password: 'Todo-Admission-Isolated-2026',
      ip: null,
      userAgent: null
    });
    const ownerId = registered.login.principal.authentication.accountId;
    const invocation: ApplicationInvocation = {
      kind: 'human',
      principal: {
        kind: 'account',
        accountId: ownerId,
        scope: { tenantId: registered.tenantId, userId: ownerId },
        proof: { kind: 'session', sessionId: registered.login.principal.session.id }
      }
    };
    const rows = async () =>
      (await pool.query('SELECT title,completed,revision FROM personal_todos ORDER BY id')).rows;
    const command = { title: 'Check original admission', commandKey: 'first' };
    const unbound = PersonalTodos.postgres(pool);
    await expect(unbound.forInvocation(invocation).create(ownerId, command)).rejects.toThrow(
      'todos_invocation_unavailable'
    );
    expect(await rows()).toEqual([]);
    unbound.dispose();

    let allowed = false;
    const seen: { invocation: ApplicationInvocation; ownerId: string; capability: string }[] = [];
    const admission: TodoAdmission = async (original, subjectId, capability, action) => {
      seen.push({ invocation: original, ownerId: subjectId, capability });
      if (original !== invocation || subjectId !== ownerId) throw new Error('owner_mismatch');
      if (!allowed) throw new Error('todo_test_admission_denied');
      return action();
    };
    const service = PersonalTodos.postgres(pool, admission);
    const access = service.forInvocation(invocation);
    await expect(access.create(ownerId, command)).rejects.toThrow('todo_test_admission_denied');
    expect(await rows()).toEqual([]);
    expect(seen[0]).toEqual({ invocation, ownerId, capability: 'todos.create' });
    expect(seen[0]?.invocation).toBe(invocation);

    allowed = true;
    expect(() => service.create(ownerId, command)).toThrow('todos_invocation_required');
    const todo = await access.create(ownerId, command);
    expect((await access.list(ownerId)).todos).toHaveLength(1);
    await access.update(ownerId, todo.id, {
      title: command.title,
      completed: true,
      expectedRevision: 1
    });
    const beforeRevocation = await rows();
    expect(beforeRevocation).toEqual([{ title: command.title, completed: 1, revision: 2 }]);

    allowed = false;
    await expect(
      access.create(ownerId, { title: 'Must not persist', commandKey: 'revoked' })
    ).rejects.toThrow('todo_test_admission_denied');
    await expect(
      access.update(ownerId, todo.id, {
        title: 'Must not overwrite',
        completed: false,
        expectedRevision: 2
      })
    ).rejects.toThrow('todo_test_admission_denied');
    await expect(access.list(ownerId)).rejects.toThrow('todo_test_admission_denied');
    expect(await rows()).toEqual(beforeRevocation);
    expect(seen.slice(-3).map((entry) => entry.capability)).toEqual([
      'todos.create',
      'todos.update',
      'todos.read'
    ]);
    service.dispose();

    allowed = true;
    const restored = PersonalTodos.postgres(reopened, admission);
    expect((await restored.forInvocation(invocation).list(ownerId)).todos).toEqual([
      expect.objectContaining({ id: todo.id, completed: true, revision: 2 })
    ]);
    restored.dispose();
  } finally {
    accounts.close();
    await reopened.end();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  }
}, 60000);
