import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqlLoginEventReader } from '../apps/api/src/storage/login-event-reader.js';

it('filters login history by tenant and literal email text, and pages with a total', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-login-events-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.query(
      `CREATE TABLE login_events(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,email TEXT NOT NULL,outcome TEXT NOT NULL,method TEXT NOT NULL,surface TEXT NOT NULL,created_at TEXT NOT NULL)`
    );
    const tenant = newEntityId();
    const rows = [
      [tenant, 'Ann_Lee@example.com', 'success', '2026-01-01T00:00:00.000Z'],
      [tenant, 'annxlee@example.com', 'failure', '2026-01-02T00:00:00.000Z'],
      [tenant, '100%@example.com', 'success', '2026-01-03T00:00:00.000Z'],
      [newEntityId(), 'ann_lee@example.com', 'success', '2026-01-04T00:00:00.000Z']
    ];
    for (const [tenantId, email, outcome, at] of rows)
      await db.query("INSERT INTO login_events VALUES(?,?,'user',?,?,'password','app',?)", [
        newEntityId(),
        tenantId!,
        email!,
        outcome!,
        at!
      ]);
    const reader = new SqlLoginEventReader(sqliteEngine(db));
    const base = { sort: 'created_at', order: 'DESC' as const, page: 1, pageSize: 20 };

    const underscore = await reader.loginEvents(tenant, { ...base, search: 'ANN_' });
    expect(underscore.data.map((row) => row['email'])).toEqual(['Ann_Lee@example.com']);
    expect(underscore.total).toBe(1);
    expect(
      (await reader.loginEvents(tenant, { ...base, search: '%' })).data.map((row) => row['email'])
    ).toEqual(['100%@example.com']);

    const failures = await reader.loginEvents(tenant, { ...base, outcome: 'failure' });
    expect(failures.data.map((row) => row['email'])).toEqual(['annxlee@example.com']);

    const window = await reader.loginEvents(tenant, {
      ...base,
      from: '2026-01-02T00:00:00.000Z',
      to: '2026-01-03T00:00:00.000Z'
    });
    expect(window.total).toBe(2);

    const second = await reader.loginEvents(tenant, {
      ...base,
      sort: 'email; DROP TABLE login_events',
      order: 'ASC',
      page: 2,
      pageSize: 2
    });
    expect(second.total).toBe(3);
    expect(second.data.map((row) => row['email'])).toEqual(['100%@example.com']);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
