import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { PersonalTodos, type TodoAdmission } from '@keeco/plugins/todos';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(maxConnections: number) {
  const config = await loadConfig(testDatabaseConfigPath);
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `todos_transaction_${randomBytes(8).toString('hex')}`;
  const pool = createPool(
    boundedTestDatabase({ ...config.database, maxConnections }, schema),
    () => {}
  );
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
  });
  cleanup.push(async () => {
    accounts.close();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const registered = await accounts.register({
    email: 'todo-transaction@example.test',
    password: 'Todo-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const owner = registered.login.principal.authentication.accountId;
  const actor = {
    tenantId: registered.tenantId,
    userId: await accounts.ensureOwnerContext(registered.login.principal.authentication)
  };
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'account',
      accountId: owner,
      scope: actor,
      proof: { kind: 'session', sessionId: registered.login.principal.session.id }
    }
  };
  // Real account/session and DB transaction, but this fixture is not the
  // production application policy root or proof of online-Web readiness.
  let rejectFinal = false;
  const admission: TodoAdmission = async (original, subjectId, _capability, action) => {
    if (original !== invocation || subjectId !== owner) throw new Error('owner_mismatch');
    return pgTransaction(pool, async () => {
      const result = await action();
      if (rejectFinal) throw new Error('final_authorization_denied');
      return result;
    });
  };
  const service = PersonalTodos.postgres(pool, admission);
  cleanup.push(async () => service.dispose());
  return {
    pool,
    owner,
    accounts,
    actor,
    access: service.forInvocation(invocation),
    rejectFinal: () => {
      rejectFinal = true;
    }
  };
}

it('uses the original transaction for create, list and update with a single available PostgreSQL connection', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async (client) => {
    const created = await w.access.create(w.owner, {
      title: 'Original transaction',
      commandKey: 'single-reader'
    });
    expect((await w.access.list(w.owner)).todos).toEqual([created]);
    const updated = await w.access.update(w.owner, created.id, {
      title: 'Updated in original transaction',
      completed: true,
      expectedRevision: created.revision
    });
    expect(updated).toMatchObject({ id: created.id, revision: 2, completed: true });
    expect((await client.query('SELECT title,revision FROM personal_todos')).rows).toEqual([
      { title: updated.title, revision: 2 }
    ]);
  });
  expect((await w.access.list(w.owner)).todos).toHaveLength(1);
}, 30000);

for (const operation of ['create', 'update'] as const)
  it(`rolls back todo ${operation} when the original admission rejects at final commit`, async () => {
    const w = await world(2);
    const created = await w.access.create(w.owner, { title: 'Original', commandKey: 'initial' });
    w.rejectFinal();
    await expect(
      operation === 'create'
        ? w.access.create(w.owner, { title: 'Must roll back', commandKey: 'rejected' })
        : w.access.update(w.owner, created.id, {
            title: 'Must roll back',
            completed: true,
            expectedRevision: created.revision
          })
    ).rejects.toThrow('final_authorization_denied');
    expect(
      (await w.pool.query('SELECT id,title,completed,revision FROM personal_todos')).rows
    ).toEqual([{ id: created.id, title: 'Original', completed: 0, revision: 1 }]);
  }, 30000);

it('rejects a deferred domain read after its original PostgreSQL transaction has closed', async () => {
  const w = await world(1);
  const service = PersonalTodos.postgres(w.pool);
  await service.create(w.owner, { title: 'Private', commandKey: 'original' });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let result: Promise<unknown> | undefined;
  try {
    await pgTransaction(w.pool, async () => {
      result = wait
        .then(() => service.list(w.owner))
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
    });
    release();
    expect(await result).toMatchObject({ error: { message: 'pg_transaction_closed' } });
  } finally {
    release();
    await result;
    service.dispose();
  }
}, 30000);
