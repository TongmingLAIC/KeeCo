import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { DirectoryService } from '@keeco/plugins/directory';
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
  const config = await loadConfig(
    process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
  );
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `directory_transaction_${randomBytes(8).toString('hex')}`;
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
    email: 'directory-transaction@example.test',
    password: 'Directory-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const accountId = registered.login.principal.authentication.accountId;
  const owner = (
    await pool.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
      [accountId]
    )
  ).rows[0]!.owner_user_id;
  const organizations = [0, 1].map(() => ({
    tenantId: newEntityId(),
    memberId: newEntityId(),
    teamId: newEntityId()
  }));
  await pgTransaction(pool, async (client) => {
    for (const [index, organization] of organizations.entries()) {
      await client.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,$2,'organization','active')",
        [organization.tenantId, `Organization ${index}`]
      );
      // Explicitly attach a member to this already registered account. The
      // deferred identity FK permits this order without provisioning another account.
      await client.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [organization.memberId, accountId, organization.tenantId]
      );
      await client.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
         SELECT $1,$2,email,$3,'active','[]',password_hash,now(),now() FROM identity_users WHERE id=$4`,
        [organization.memberId, organization.tenantId, `Member ${index}`, owner]
      );
      await client.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
        organization.teamId,
        organization.tenantId,
        `Team ${index}`
      ]);
    }
  });
  expect((await pool.query('SELECT id FROM identity_accounts')).rows).toEqual([{ id: accountId }]);
  const directory = new DirectoryService(pool);
  const selected = organizations[0]!;
  const input = { query: '', offset: 0, limit: 20 };
  return {
    pool,
    accountId,
    owner,
    selected,
    directory,
    people: () => directory.searchPeople([selected.tenantId], input),
    teams: () => directory.searchTeams([selected.tenantId], input)
  };
}

it.each(['member-left', 'account-disabled', 'team-deleted'] as const)(
  'reads the original transaction after %s without exposing another connection snapshot',
  async (change) => {
    const w = await world(2);
    const before = change === 'team-deleted' ? await w.teams() : await w.people();
    expect(before.items).toHaveLength(1);
    expect(before.items[0]!.organizationId).toBe(w.selected.tenantId);
    await expect(
      pgTransaction(w.pool, async (client) => {
        if (change === 'member-left')
          await client.query(
            "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
            [w.selected.memberId]
          );
        else if (change === 'account-disabled')
          await client.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
            w.accountId
          ]);
        else await client.query('UPDATE teams SET deleted=true WHERE id=$1', [w.selected.teamId]);
        expect(change === 'team-deleted' ? await w.teams() : await w.people()).toEqual({
          items: [],
          nextOffset: null
        });
        throw new Error('restore_original_transaction');
      })
    ).rejects.toThrow('restore_original_transaction');
    expect(change === 'team-deleted' ? await w.teams() : await w.people()).toEqual(before);
    expect(
      (await w.pool.query('SELECT owner_user_id FROM identity_accounts WHERE id=$1', [w.accountId]))
        .rows
    ).toEqual([{ owner_user_id: w.owner }]);
  },
  30000
);

it('reads members and teams on the original single PostgreSQL connection', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async () => {
    const people = await w.people();
    expect(people.items).toEqual([
      expect.objectContaining({
        memberId: w.selected.memberId,
        accountId: w.accountId,
        organizationId: w.selected.tenantId
      })
    ]);
    expect((await w.teams()).items).toEqual([
      expect.objectContaining({
        id: w.selected.teamId,
        organizationId: w.selected.tenantId
      })
    ]);
  });
}, 30000);

it.each(['people', 'teams'] as const)(
  'refuses deferred %s reads after the original transaction closes',
  async (operation) => {
    const w = await world(1);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let result: Promise<unknown> | undefined;
    try {
      await pgTransaction(w.pool, async () => {
        result = wait
          .then(async () => w[operation]())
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
    }
  },
  30000
);
