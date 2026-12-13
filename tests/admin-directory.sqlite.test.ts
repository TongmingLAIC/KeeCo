import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAdminDirectory } from '../apps/api/src/storage/admin-directory-store.js';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('keeps legacy login events and provider bills when the directory tables converge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-admin-directory-'));
  try {
    const path = join(root, 'isolated.sqlite');
    let db = await SqliteDatabase.open(path);
    await ensureTestLocalOwner(db);
    const tenant = String(
      (await db.query('SELECT id FROM identity_tenants LIMIT 1')).rows[0]!['id']
    );
    await db.migrate('management-directory', 1, [
      {
        sql: `CREATE TABLE login_events(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,account_id TEXT NOT NULL DEFAULT '',email TEXT NOT NULL DEFAULT '',outcome TEXT NOT NULL,method TEXT NOT NULL,surface TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',ip TEXT,user_agent TEXT NOT NULL DEFAULT '',request_id TEXT NOT NULL DEFAULT '',failure_count INTEGER NOT NULL DEFAULT 0,remaining_attempts INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL)`
      },
      { sql: 'CREATE INDEX login_events_tenant_time ON login_events(tenant_id,created_at,id)' },
      {
        sql: `CREATE TABLE billing_provider_bills(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),provider TEXT NOT NULL,amount_cents TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL)`
      }
    ]);
    await db.query(
      "INSERT INTO login_events(id,tenant_id,user_id,email,outcome,method,surface,ip,created_at) VALUES('event',?,'user','a@example.test','success','password','app',NULL,'2026-01-02T03:04:05.000Z')",
      [tenant]
    );
    await db.query(
      "INSERT INTO billing_provider_bills VALUES('bill',?,'provider','1250','paid','2026-01-02T03:04:05.000Z')",
      [tenant]
    );
    for (const _open of ['upgraded', 'reopened']) {
      const directory = await openSqliteAdminDirectory(db, await openSqliteMonthlyBudget(db));
      expect(await directory.providerBills(tenant)).toEqual([
        { id: 'bill', provider: 'provider', amount_cents: 1250, status: 'paid' }
      ]);
      const events = await directory.loginEvents(tenant, {
        sort: 'created_at',
        order: 'DESC',
        page: 1,
        pageSize: 20
      });
      expect(events.data).toMatchObject([{ id: 'event', ip: '', source_session: null }]);
      expect(
        (await db.query("SELECT period_start,currency FROM billing_provider_bills WHERE id='bill'"))
          .rows
      ).toEqual([{ period_start: '2026-01-02', currency: 'CNY' }]);
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    await db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('lists users with their search, login and budget views', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-admin-directory-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await ensureTestLocalOwner(db);
    const user = (
      await db.query('SELECT id,tenant_id,email,display_name FROM identity_users LIMIT 1')
    ).rows[0]!;
    const tenant = String(user['tenant_id']);
    const budget = await openSqliteMonthlyBudget(db);
    const directory = await openSqliteAdminDirectory(db, budget);
    await db.query(
      "INSERT INTO login_events(id,tenant_id,user_id,email,outcome,created_at) VALUES('login',?,?,'',?,'2026-01-02T03:04:05.000Z')",
      [tenant, String(user['id']), 'success']
    );
    const query = { status: '', search: '', limit: null, offset: 0, canReadLogins: true };
    const listed = await directory.users(tenant, query);
    expect(listed.total).toBe(1);
    expect(listed.data[0]).toMatchObject({
      id: user['id'],
      last_login_at: '2026-01-02T03:04:05.000Z'
    });
    expect(listed.data[0]).not.toHaveProperty('password_hash');
    const needle = String(user['email']).slice(0, 3).toUpperCase();
    expect((await directory.users(tenant, { ...query, search: needle })).total).toBe(1);
    expect((await directory.users(tenant, { ...query, search: '%' })).total).toBe(0);
    expect((await directory.users(tenant, { ...query, status: 'suspended' })).total).toBe(0);
    const members = await directory.members(tenant, '2026-01', '1000', '5.000000000000');
    expect(members).toMatchObject([
      { id: user['id'], quota_tokens: '1000', token_source: 'tenant', quota_conflict: false }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
