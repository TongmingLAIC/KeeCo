import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction, postgresEngine } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { NotificationService, SqlNotificationStore } from '@keeco/notification-service';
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
  const schema = `notification_tx_${randomBytes(8).toString('hex')}`;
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
    email: 'notification-transaction@example.test',
    password: 'Notification-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const accountId = registered.login.principal.authentication.accountId;
  const ownerRow = await pool.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
    [accountId]
  );
  const owner = { tenantId: registered.tenantId, userId: ownerRow.rows[0]!.owner_user_id };
  const store = new SqlNotificationStore(postgresEngine(pool));
  const service = new NotificationService(store);
  return {
    pool,
    owner,
    store,
    service,
    create: (sourceKey = 'original') =>
      service.create({
        ...owner,
        sourceKey,
        title: 'Transaction-owned notification',
        body: '',
        level: 'info',
        actionLabel: '',
        actionRoute: ''
      })
  };
}

it('creates, reads and acknowledges notifications on the original single PostgreSQL connection', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async (client) => {
    const original = await w.create();
    expect((await w.service.list(w.owner.tenantId, w.owner.userId, 20)).data).toEqual([original]);
    const receipt = await w.service.markRead(w.owner.tenantId, w.owner.userId, original.id);
    expect(receipt.readAt).toBeInstanceOf(Date);
    expect((await w.create()).id).toBe(original.id);
    expect((await client.query('SELECT read_at FROM app_notifications')).rows[0].read_at).toEqual(
      receipt.readAt
    );
  });
  const committed = await w.store.list(w.owner.tenantId, w.owner.userId, 20);
  expect(committed.data).toHaveLength(1);
  expect(committed.unreadCount).toBe(0);
}, 30000);

it('rolls back an internal notification when its original producing transaction rejects', async () => {
  const w = await world(2);
  await expect(
    pgTransaction(w.pool, async () => {
      await w.create();
      throw new Error('producer_commit_denied');
    })
  ).rejects.toThrow('producer_commit_denied');
  expect((await w.store.list(w.owner.tenantId, w.owner.userId, 20)).data).toEqual([]);
}, 30000);

it('uses the owner status from the original transaction rather than another connection snapshot', async () => {
  const w = await world(2);
  await pgTransaction(w.pool, async (client) => {
    await client.query("UPDATE identity_users SET status='disabled' WHERE id=$1", [w.owner.userId]);
    await expect(w.create()).rejects.toMatchObject({ code: 'notification_not_found' });
  });
  expect((await w.store.list(w.owner.tenantId, w.owner.userId, 20)).data).toEqual([]);
}, 30000);

it('refuses deferred notification reads after the original PostgreSQL transaction closes', async () => {
  const w = await world(1);
  await w.create();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let result: Promise<unknown> | undefined;
  try {
    await pgTransaction(w.pool, async () => {
      result = wait
        .then(() => w.store.list(w.owner.tenantId, w.owner.userId, 20))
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
}, 30000);
