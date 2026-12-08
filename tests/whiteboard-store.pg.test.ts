import { verifyWhiteboardListing } from './helpers/whiteboard-listing.js';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, pgTransaction, postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import * as whiteboard from '@keeco/plugins/whiteboard';
import type { BoardActor } from '@keeco/plugins/whiteboard';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
/** A registered account in the shape a pinned schema stores it; today's account store needs a later schema. */
async function seedPinnedAccount(pool: Pool, email: string): Promise<string> {
  const accountId = newEntityId(),
    tenantId = newEntityId(),
    userId = newEntityId();
  await pool.query("INSERT INTO identity_accounts(id,authentication_mode) VALUES ($1,'account')", [
    accountId
  ]);
  await pool.query(
    "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES ($1,$2,$2,'unusable:whiteboard-test')",
    [accountId, email]
  );
  await pool.query("INSERT INTO identity_tenants(id,name,kind) VALUES ($1,$2,'personal')", [
    tenantId,
    email
  ]);
  await pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,password_change_required,created_at,updated_at)
     VALUES ($1,$2,$3,$3,'active','["tenant_admin"]','unusable:account',false,now(),now())`,
    [userId, tenantId, email]
  );
  await pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES ($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  await pool.query('UPDATE identity_accounts SET owner_user_id=$1 WHERE id=$2', [
    userId,
    accountId
  ]);
  return accountId;
}

async function world(throughVersion?: string) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw Error('Independent test database required');
  const schema = `whiteboard_store_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase({ ...config.database, maxConnections: 1 }, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema, throughVersion ? { throughVersion } : {});
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
  });
  cleanup.push(async () => accounts.close());
  const owners: string[] = [];
  for (const email of ['owner', 'other']) {
    if (throughVersion) {
      owners.push(await seedPinnedAccount(pool, `${email}@whiteboard.example.test`));
      continue;
    }
    const account = await accounts.register({
      email: `${email}@whiteboard.example.test`,
      password: 'Whiteboard-Isolated-2026',
      ip: null,
      userAgent: null
    });
    owners.push(account.login.principal.authentication.accountId);
  }
  const createStore = (target: Pool) => whiteboard.createWhiteboardStore(postgresEngine(target));
  const store = createStore(pool);
  let denied = false;
  // Original transaction boundary with a deterministic final-policy rejection;
  // no model adapter and no claim of a production Web application-policy root.
  const service = new whiteboard.WhiteboardService(store, {
    application: async (_actor, _permission, action) =>
      pgTransaction(pool, async () => {
        const result = await action();
        if (denied) throw Error('final_authorization_denied');
        return result;
      })
  });
  cleanup.push(() => service.dispose());
  const actor: BoardActor = { ownerId: owners[0]!, source: 'human' };
  const other: BoardActor = { ownerId: owners[1]!, source: 'human' };
  return {
    pool,
    schema,
    database,
    createStore,
    store,
    service,
    actor,
    other,
    deny: () => {
      denied = true;
    }
  };
}
const command = {
  action: 'apply' as const,
  batch: {
    key: 'original-command',
    creates: [
      {
        ref: 'note',
        body: {
          kind: 'rect' as const,
          x: 1,
          y: 2,
          width: 150,
          height: 60,
          text: 'Original content'
        }
      }
    ]
  }
};

it('upgrades existing accounts with a recoverable forward migration and preserves data on repeated migration', async () => {
  const w = await world('0380');
  const identities = async () =>
    (await w.pool.query('SELECT * FROM identity_accounts ORDER BY id')).rows;
  const credentials = async () =>
    (await w.pool.query('SELECT * FROM identity_account_credentials ORDER BY account_id')).rows;
  const history = async () =>
    (await w.pool.query('SELECT * FROM keeco_schema_migrations ORDER BY name')).rows;
  const beforeIdentities = await identities();
  const beforeCredentials = await credentials();
  const beforeHistory = await history();
  await w.pool.query('CREATE TABLE whiteboards (existing_value TEXT)');
  await w.pool.query("INSERT INTO whiteboards VALUES ('preserve conflicting data')");
  await expect(migrate(w.pool, resolve('migrations'), w.schema)).rejects.toMatchObject({
    code: '42P07'
  });
  expect(await identities()).toEqual(beforeIdentities);
  expect(await credentials()).toEqual(beforeCredentials);
  expect(await history()).toEqual(beforeHistory);
  expect((await w.pool.query('SELECT * FROM whiteboards')).rows).toEqual([
    { existing_value: 'preserve conflicting data' }
  ]);
  // Remove only this test's deliberate collision, then retry the original migration.
  await w.pool.query('DROP TABLE whiteboards');
  expect(
    await migrate(w.pool, resolve('migrations'), w.schema, { throughVersion: '0381' })
  ).toEqual(['0381_whiteboards.sql']);
  expect(await identities()).toEqual(beforeIdentities);
  expect(await credentials()).toEqual(beforeCredentials);
  await migrate(w.pool, resolve('migrations'), w.schema, { throughVersion: '0440' });
  const board = await w.service.create(w.actor, 'Migrated original board');
  const edited = await w.service.command(w.actor, board.id, command);
  const migratedHistory = await history();
  expect(
    await migrate(w.pool, resolve('migrations'), w.schema, { throughVersion: '0440' })
  ).toEqual([]);
  expect(await w.service.read(w.actor, board.id)).toEqual(edited);
  expect(await history()).toEqual(migratedHistory);
  expect(await identities()).toEqual(beforeIdentities);
  expect(await credentials()).toEqual(beforeCredentials);
}, 30000);

it('rejects missing or mismatched stored document identities and versions', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Intact');
  for (const body of [
    ...['id', 'ownerId', 'version'].map((key) =>
      Object.fromEntries(Object.entries(board).filter(([field]) => field !== key))
    ),
    { ...board, id: null },
    { ...board, id: w.other.ownerId },
    { ...board, ownerId: null },
    { ...board, ownerId: w.other.ownerId },
    { ...board, version: null },
    { ...board, version: board.version + 1 }
  ]) {
    await expect(
      w.pool.query('UPDATE whiteboards SET body=$1 WHERE id=$2', [JSON.stringify(body), board.id])
    ).rejects.toMatchObject({ code: '23514' });
    expect(await w.service.read(w.actor, board.id)).toEqual(board);
  }
  await expect(
    w.store.save({ ...board, id: newEntityId(), ownerId: newEntityId() }, null)
  ).rejects.toMatchObject({ code: '23503' });
  expect(await w.service.list(w.actor)).toHaveLength(1);
}, 30000);

it('persists original account, board, object and operation IDs across a new pool, preserving replay and ownership', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Original board');
  const edited = await w.service.command(w.actor, board.id, command);
  expect(edited.objects).toHaveLength(1);
  expect(edited.operations).toHaveLength(1);
  await expect(w.service.read(w.other, board.id)).rejects.toMatchObject({ statusCode: 404 });
  expect(await w.service.list(w.other)).toEqual([]);
  await w.service.dispose();
  const second = createPool(w.database, () => {});
  cleanup.push(() => second.end());
  const reopened = new whiteboard.WhiteboardService(w.createStore(second));
  cleanup.push(() => reopened.dispose());
  expect(await reopened.read(w.actor, board.id)).toEqual(edited);
  expect(await reopened.command(w.actor, board.id, command)).toEqual(edited);
  expect(await reopened.list(w.actor)).toEqual([
    { id: board.id, title: board.title, updatedAt: edited.updatedAt }
  ]);
  expect((await second.query('SELECT owner_id,version FROM whiteboards')).rows).toEqual([
    { owner_id: w.actor.ownerId, version: edited.version }
  ]);
}, 30000);

it('keeps create, read and edits in the original single-connection transaction and rolls back all effects', async () => {
  const w = await world();
  await expect(
    pgTransaction(w.pool, async (client) => {
      const board = await w.service.create(w.actor, 'Transient board');
      await w.service.command(w.actor, board.id, command);
      expect((await w.service.read(w.actor, board.id)).objects).toHaveLength(1);
      expect(await w.service.list(w.actor)).toHaveLength(1);
      expect((await client.query('SELECT * FROM whiteboards')).rowCount).toBe(1);
      throw Error('outer_rollback');
    })
  ).rejects.toThrow('outer_rollback');
  expect(await w.service.list(w.actor)).toEqual([]);
}, 30000);

it.each(['create', 'edit'] as const)(
  'rolls back %s and original operation receipts on final authorization refusal',
  async (operation) => {
    const w = await world();
    const board = await w.service.create(w.actor, 'Original');
    const before = (await w.pool.query('SELECT * FROM whiteboards')).rows;
    w.deny();
    await expect(
      operation === 'create'
        ? w.service.create(w.actor, 'Refused')
        : w.service.command(w.actor, board.id, command)
    ).rejects.toThrow('final_authorization_denied');
    expect((await w.pool.query('SELECT * FROM whiteboards')).rows).toEqual(before);
  },
  30000
);

it('rejects duplicate IDs, stale CAS and foreign-owner replacements without changing original content', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Original');
  const changed = { ...board, title: 'Saved once', version: board.version + 1 };
  expect(await w.store.save(changed, board.version)).toBe(true);
  expect(await w.store.save({ ...board, title: 'Stale' }, board.version)).toBe(false);
  expect(
    await w.store.save(
      { ...changed, ownerId: w.other.ownerId, title: 'Other owner' },
      changed.version
    )
  ).toBe(false);
  expect(await w.store.save({ ...board, title: 'Duplicate' }, null)).toBe(false);
  expect(await w.store.read(board.id)).toEqual(changed);
}, 30000);

it('refuses delayed reads after the inherited transaction closes and preserves database failures', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Private');
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let result: Promise<unknown> | undefined;
  try {
    await pgTransaction(w.pool, async () => {
      result = wait
        .then(() => w.store.read(board.id))
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
    });
    release();
    expect(await result).toMatchObject({ error: { message: 'pg_transaction_closed' } });
    expect(await w.store.read('invalid-id')).toBeNull();
    await w.pool.query('ALTER TABLE whiteboards RENAME TO unavailable_whiteboards');
    await expect(w.store.list(w.actor.ownerId)).rejects.toMatchObject({ code: '42P01' });
  } finally {
    release();
    await result;
  }
}, 30000);

it('refuses oversized documents without truncating content or replacing the previous operation ledger', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Original');
  const edited = await w.service.command(w.actor, board.id, command);
  await expect(
    w.store.save(
      { ...edited, title: 'x'.repeat(12_000_000), version: edited.version + 1 },
      edited.version
    )
  ).rejects.toMatchObject({ statusCode: 413 });
  expect(await w.store.read(board.id)).toEqual(edited);
}, 30000);

it('merges independent edits from two PostgreSQL pools without losing either operation receipt', async () => {
  const w = await world();
  const board = await w.service.create(w.actor, 'Concurrent board');
  const original = await w.service.command(w.actor, board.id, command);
  const secondPool = createPool(w.database, () => {});
  cleanup.push(() => secondPool.end());
  const second = new whiteboard.WhiteboardService(w.createStore(secondPool));
  cleanup.push(() => second.dispose());
  await Promise.all([
    w.service.command(w.actor, board.id, {
      action: 'apply',
      batch: {
        key: 'edit-original',
        updates: [
          {
            id: original.objects[0]!.id,
            version: original.objects[0]!.version,
            body: { kind: 'rect', x: 1, y: 2, width: 150, height: 60, text: 'Edited original' }
          }
        ]
      }
    }),
    second.command(w.actor, board.id, {
      action: 'apply',
      batch: {
        key: 'independent-add',
        creates: [
          {
            ref: 'new-note',
            body: {
              kind: 'rect',
              x: 200,
              y: 2,
              width: 150,
              height: 60,
              text: 'Independent addition'
            }
          }
        ]
      }
    })
  ]);
  const result = await w.service.read(w.actor, board.id);
  expect(result.objects.map((row) => row.text).sort()).toEqual([
    'Edited original',
    'Independent addition'
  ]);
  expect(result.operations.map((row) => row.key).sort()).toEqual([
    'edit-original',
    'independent-add',
    'original-command'
  ]);
  expect(result.version).toBe(original.version + 2);
}, 30000);

it('finds all boards and active session scopes beyond the old 200-row boundary', async () => {
  const w = await world();
  await verifyWhiteboardListing(w.service, w.store, w.actor, w.other);
});
