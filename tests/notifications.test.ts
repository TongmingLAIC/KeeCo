import { newEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  InMemoryNotificationStore,
  NotificationService,
  SqlNotificationStore,
  type CreateNotification,
  type NotificationStore
} from '@keeco/plugins/notifications';
import { openSqliteNotificationStore } from './helpers/local-stores.js';

/**
 * P15 batch 1 contract: user notifications (legacy notifications module —
 * owner-scoped list with total unread count, idempotent mark-read, validated
 * internal create). Runs identically against the in-memory store and the one
 * SQL store on the SQLite and PostgreSQL engines. Each run uses a private
 * database or schema which is removed after the test.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

interface Owner {
  tenantId: string;
  userId: string;
}

const newOwner = (): Owner => ({
  tenantId: newEntityId(),
  userId: newEntityId()
});

function input(owner: Owner, overrides: Partial<CreateNotification> = {}): CreateNotification {
  return {
    tenantId: owner.tenantId,
    userId: owner.userId,
    title: 'Run finished',
    body: '',
    level: 'info',
    actionLabel: '',
    actionRoute: '',
    ...overrides
  };
}

it('keeps in-memory read timestamps after same-tick creates', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const owner = newOwner();
    const store = new InMemoryNotificationStore();
    await store.create(input(owner));
    const second = await store.create(input(owner));
    const read = await store.markRead(owner.tenantId, owner.userId, second.id);
    expect(read.readAt?.getTime()).toBeGreaterThanOrEqual(second.createdAt.getTime());
    expect(read.updatedAt.getTime()).toBeGreaterThanOrEqual(second.createdAt.getTime());
  } finally {
    vi.useRealTimers();
  }
});

function contractSuite(
  label: string,
  make: () => Promise<{ store: NotificationStore; service: NotificationService; owner: Owner }>
): void {
  describe(`notifications (${label})`, () => {
    it('creates, lists newest-first, and counts ALL unread beyond the page', async () => {
      const { service, owner } = await make();
      const first = await service.create(input(owner, { title: 'n1' }));
      expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(first.readAt).toBeNull();
      await service.create(input(owner, { title: 'n2' }));
      await service.create(input(owner, { title: 'n3' }));
      const page = await service.list(owner.tenantId, owner.userId, 2);
      expect(page.data.map((n) => n.title)).toEqual(['n3', 'n2']);
      // Legacy window function: unread count spans the owner, not the page.
      expect(page.unreadCount).toBe(3);
    });

    it('mark-read is idempotent and preserves the first read timestamp', async () => {
      const { service, owner } = await make();
      const created = await service.create(input(owner));
      const read = await service.markRead(owner.tenantId, owner.userId, created.id);
      expect(read.readAt).toBeInstanceOf(Date);
      const again = await service.markRead(owner.tenantId, owner.userId, created.id);
      expect(again.readAt!.getTime()).toBe(read.readAt!.getTime());
      const page = await service.list(owner.tenantId, owner.userId, 20);
      expect(page.unreadCount).toBe(0);
    });

    it('deduplicates concurrent source deliveries and preserves read acknowledgement', async () => {
      const { service, owner } = await make();
      const event = input(owner, { sourceKey: 'companion:goal:retry' });
      const [first, retry] = await Promise.all([service.create(event), service.create(event)]);
      expect(retry.id).toBe(first.id);
      const read = await service.markRead(owner.tenantId, owner.userId, first.id);
      const later = await service.create({ ...event, title: 'retry must not overwrite' });
      expect(later.title).toBe(first.title);
      expect(later.readAt).toEqual(read.readAt);
      expect((await service.list(owner.tenantId, owner.userId, 20)).data).toHaveLength(1);
      expect('sourceKey' in first).toBe(false);
      expect('sourceKey' in retry).toBe(false);
      expect('sourceKey' in read).toBe(false);
      expect('sourceKey' in (await service.list(owner.tenantId, owner.userId, 20)).data[0]!).toBe(
        false
      );
    });

    it('scopes strictly by owner and rejects unknown reads', async () => {
      const { service, owner } = await make();
      await service.create(input(owner));
      expect(await service.list(owner.tenantId, 'other', 20)).toEqual({
        data: [],
        unreadCount: 0
      });
      expect(await service.list('t-other', owner.userId, 20)).toEqual({
        data: [],
        unreadCount: 0
      });
      await expect(
        service.markRead(owner.tenantId, owner.userId, 'missing0000x')
      ).rejects.toMatchObject({ code: 'notification_not_found' });
      // Legacy parity: a malformed-but-nonempty id misses the UPDATE.
      await expect(
        service.markRead(owner.tenantId, owner.userId, 'not a real id')
      ).rejects.toMatchObject({ code: 'notification_not_found' });
      await expect(service.markRead(owner.tenantId, owner.userId, '')).rejects.toMatchObject({
        code: 'notification_invalid'
      });
      await expect(service.markRead('', owner.userId, 'someid')).rejects.toMatchObject({
        code: 'notification_invalid'
      });
    });

    it('clamps the list limit to the legacy default 20 / maximum 50', async () => {
      const { service, store, owner } = await make();
      for (let index = 0; index < 55; index += 1)
        await store.create(input(owner, { title: `n${index}` }));
      // Legacy: limit ≤0 or >50 falls back to the default page of 20.
      for (const raw of [0, -3, 51, Number.NaN, 20]) {
        const page = await service.list(owner.tenantId, owner.userId, raw);
        expect(page.data.length).toBe(20);
        expect(page.unreadCount).toBe(55);
      }
      expect((await service.list(owner.tenantId, owner.userId, 50)).data.length).toBe(50);
    });

    it('validates create input with the legacy field bounds', async () => {
      const { service, owner } = await make();
      await expect(service.create(input(owner, { title: '  ' }))).rejects.toMatchObject({
        code: 'notification_invalid'
      });
      await expect(service.create(input(owner, { title: 'x'.repeat(161) }))).rejects.toMatchObject({
        code: 'notification_invalid'
      });
      await expect(service.create(input(owner, { level: 'fatal' }))).rejects.toMatchObject({
        code: 'notification_invalid'
      });
      await expect(service.create(input(owner, { body: 'x'.repeat(2001) }))).rejects.toMatchObject({
        code: 'notification_invalid'
      });
      await expect(
        service.create(input(owner, { actionLabel: 'x'.repeat(41) }))
      ).rejects.toMatchObject({ code: 'notification_invalid' });
      await expect(
        service.create(input(owner, { actionRoute: 'x'.repeat(513) }))
      ).rejects.toMatchObject({ code: 'notification_invalid' });
      // Defaults and trimming: level defaults to info, fields are trimmed.
      const created = await service.create(input(owner, { title: '  hello  ', level: '' }));
      expect(created.title).toBe('hello');
      expect(created.level).toBe('info');
      for (const level of ['success', 'warning', 'error'] as const) {
        expect((await service.create(input(owner, { level }))).level).toBe(level);
      }
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryNotificationStore();
  return Promise.resolve({ store, service: new NotificationService(store), owner: newOwner() });
});

async function makeSqlite() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-notifications-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  cleanup.push(async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await db.query(
    'CREATE TABLE identity_users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL)'
  );
  const owner = newOwner();
  await db.query('INSERT INTO identity_users (id, tenant_id, status) VALUES (?, ?, ?)', [
    owner.userId,
    owner.tenantId,
    'active'
  ]);
  const store = await openSqliteNotificationStore(db);
  return { db, store, service: new NotificationService(store), owner };
}

contractSuite('sqlite', makeSqlite);

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('notifications (PostgreSQL)', () => {
  async function makePg() {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `notifications_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const owner = newOwner();
    // The legacy active-owner guard joins the users table; seed the owner.
    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, 'Owner', 'active', '[]', 'x', now(), now())`,
      [owner.userId, owner.tenantId, `${owner.userId}@example.com`]
    );
    const engine = postgresEngine(pool);
    const store = new SqlNotificationStore(engine);
    return { engine, store, service: new NotificationService(store), owner };
  }

  contractSuite('pg', makePg);

  it('refuses to create notifications for missing or inactive owners', async () => {
    const { service, owner } = await makePg();
    await expect(service.create(input(owner, { userId: 'ghost-user' }))).rejects.toMatchObject({
      code: 'notification_not_found'
    });
  });
});
