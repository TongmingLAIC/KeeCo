import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, pgTransaction, postgresEngine } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import {
  NotificationService,
  SqlNotificationStore,
  type NotificationAdmission,
  type NotificationInvocation
} from '@keeco/plugins/notifications';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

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
  await migrate(pool, resolve('migrations'), schema);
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
  const invocation: NotificationInvocation = {
    kind: 'human',
    principal: {
      kind: 'account',
      accountId,
      scope: owner,
      proof: { kind: 'session', sessionId: registered.login.principal.session.id }
    }
  };
  let rejectFinal = false;
  // Real account/session and DB transaction. Production application grants and
  // the online-Web composition remain separate acceptance requirements.
  const admission: NotificationAdmission = async (
    original,
    selected,
    _capability,
    _args,
    action
  ) => {
    if (
      original !== invocation ||
      selected.tenantId !== owner.tenantId ||
      selected.userId !== owner.userId
    )
      throw new Error('owner_mismatch');
    return pgTransaction(pool, async () => {
      const result = await action();
      if (rejectFinal) throw new Error('final_authorization_denied');
      return result;
    });
  };
  const store = new SqlNotificationStore(postgresEngine(pool));
  const { service, producer } = NotificationService.managed(store, admission, async () => {});
  cleanup.push(async () => service.dispose());
  return {
    pool,
    owner,
    store,
    access: service.forInvocation(invocation),
    create: (sourceKey = 'original') =>
      producer.create({
        ...owner,
        sourceKey,
        title: 'Transaction-owned notification',
        body: '',
        level: 'info',
        actionLabel: '',
        actionRoute: ''
      }),
    rejectFinal: () => {
      rejectFinal = true;
    }
  };
}

it('creates, reads and acknowledges notifications on the original single PostgreSQL connection', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async (client) => {
    const original = await w.create();
    expect((await w.access.list(w.owner.tenantId, w.owner.userId)).data).toEqual([original]);
    const receipt = await w.access.markRead(w.owner.tenantId, w.owner.userId, original.id);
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

it('rolls back an acknowledgement when original admission rejects at final commit', async () => {
  const w = await world(2);
  const notification = await w.create();
  w.rejectFinal();
  await expect(
    w.access.markRead(w.owner.tenantId, w.owner.userId, notification.id)
  ).rejects.toThrow('final_authorization_denied');
  const persisted = await w.store.list(w.owner.tenantId, w.owner.userId, 20);
  expect(persisted.data).toEqual([notification]);
  expect(persisted.unreadCount).toBe(1);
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
