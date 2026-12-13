import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { PersonalContacts, type ContactAdmission } from '@keeco/plugins/directory';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(maxConnections: number) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `contacts_transaction_${randomBytes(8).toString('hex')}`;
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
    email: 'contacts-transaction@example.test',
    password: 'Contacts-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const owner = registered.login.principal.authentication.accountId;
  const row = await pool.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
    [owner]
  );
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'account',
      accountId: owner,
      scope: { tenantId: registered.tenantId, userId: row.rows[0]!.owner_user_id },
      proof: { kind: 'session', sessionId: registered.login.principal.session.id }
    }
  };
  let rejectFinal = false;
  // Exercise the original account and transaction; online-Web preparation and
  // production application grants remain separate acceptance requirements.
  const admission: ContactAdmission = async (original, subjectId, _capability, action) => {
    if (original !== invocation || subjectId !== owner) throw new Error('owner_mismatch');
    return pgTransaction(pool, async () => {
      const result = await action();
      if (rejectFinal) throw new Error('final_authorization_denied');
      return result;
    });
  };
  const service = PersonalContacts.postgres(pool, admission);
  cleanup.push(async () => service.dispose());
  return {
    pool,
    owner,
    invocation,
    access: service.forInvocation(invocation),
    rejectFinal: () => {
      rejectFinal = true;
    }
  };
}

it('uses the original single PostgreSQL connection for contact create, list, update and remove', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async (client) => {
    const created = await w.access.create(w.owner, { name: 'Original', commandKey: 'single' });
    expect((await w.access.list(w.owner, {})).contacts).toEqual([created]);
    const updated = await w.access.update(w.owner, created.id, {
      name: 'Updated',
      expectedRevision: created.revision
    });
    expect(updated).toMatchObject({ id: created.id, name: 'Updated', revision: 2 });
    await w.access.remove(w.owner, created.id, { expectedRevision: updated.revision });
    expect((await w.access.list(w.owner, {})).contacts).toEqual([]);
    expect(
      (await client.query('SELECT id,name,revision,deleted FROM personal_contacts')).rows
    ).toEqual([{ id: created.id, name: 'Updated', revision: 3, deleted: 1 }]);
  });
  expect((await w.access.list(w.owner, {})).contacts).toEqual([]);
}, 30000);

it.each(['create', 'update', 'remove'] as const)(
  'rolls back contact %s when original admission rejects at final commit',
  async (operation) => {
    const w = await world(2);
    const created = await w.access.create(w.owner, { name: 'Original', commandKey: 'retained' });
    w.rejectFinal();
    await expect(
      operation === 'create'
        ? w.access.create(w.owner, { name: 'Rejected', commandKey: 'rejected' })
        : operation === 'update'
          ? w.access.update(w.owner, created.id, { name: 'Rejected', expectedRevision: 1 })
          : w.access.remove(w.owner, created.id, { expectedRevision: 1 })
    ).rejects.toThrow('final_authorization_denied');
    expect(
      (await w.pool.query('SELECT id,name,revision,deleted FROM personal_contacts')).rows
    ).toEqual([{ id: created.id, name: 'Original', revision: 1, deleted: 0 }]);
  },
  30000
);

it('refuses a deferred contact read after its original PostgreSQL transaction closes', async () => {
  const w = await world(1);
  await w.access.create(w.owner, { name: 'Private', commandKey: 'retained' });
  const reader = PersonalContacts.postgres(
    w.pool,
    async (original, subjectId, _capability, action) => {
      if (original !== w.invocation || subjectId !== w.owner) throw new Error('owner_mismatch');
      return action();
    }
  );
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let result: Promise<unknown> | undefined;
  try {
    await pgTransaction(w.pool, async () => {
      result = wait
        .then(() => reader.forInvocation(w.invocation).list(w.owner, {}))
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
    reader.dispose();
  }
}, 30000);
