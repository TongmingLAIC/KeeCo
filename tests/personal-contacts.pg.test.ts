import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { PersonalContacts } from '@keeco/plugins/directory';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

it('stores contacts in the real account schema without creating identities and restores through a new pool', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `contacts_${randomBytes(8).toString('hex')}`;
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
      email: 'contacts@example.test',
      password: 'Contacts-Isolated-2026',
      ip: null,
      userAgent: null
    });
    const authentication = registered.login.principal.authentication;
    const ownerId = authentication.accountId;
    const invocation: ApplicationInvocation = {
      kind: 'human',
      principal: {
        kind: 'account',
        accountId: ownerId,
        scope: { tenantId: registered.tenantId, userId: ownerId },
        proof: { kind: 'session', sessionId: registered.login.principal.session.id }
      }
    };
    const before = (await pool.query('SELECT count(*) AS count FROM identity_accounts')).rows[0]
      .count;
    const service = PersonalContacts.postgres(
      pool,
      async (_invocation, subjectId, _capability, action) => {
        if (subjectId !== ownerId) throw new Error('owner_mismatch');
        return action();
      }
    );
    const access = service.forInvocation(invocation);
    const contact = await access.create(ownerId, { name: '100% Ada', commandKey: 'personal' });
    await access.create(ownerId, { name: 'Bob', commandKey: 'second' });
    expect((await access.list(ownerId, { query: '%' })).contacts.map((row) => row.name)).toEqual([
      '100% Ada'
    ]);
    expect(
      (await pool.query('SELECT count(*) AS count FROM identity_accounts')).rows[0].count
    ).toBe(before);
    service.dispose();
    const resumed = PersonalContacts.postgres(
      reopened,
      async (_invocation, _subjectId, _capability, action) => action()
    );
    const restored = resumed.forInvocation(invocation);
    expect((await restored.list(ownerId, {})).contacts).toHaveLength(2);
    await restored.update(ownerId, contact.id, { name: 'Ada', expectedRevision: 1 });
    await expect(
      restored.remove(ownerId, contact.id, { expectedRevision: 1 })
    ).rejects.toMatchObject({ statusCode: 409 });
    await restored.remove(ownerId, contact.id, { expectedRevision: 2 });
    expect((await restored.list(ownerId, {})).contacts.map((row) => row.name)).toEqual(['Bob']);
    resumed.dispose();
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
