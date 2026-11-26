import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { SqliteConnectionCoreStore } from '@keeco/connections';

let dir: string;
let db: SqliteDatabase;
let store: SqliteConnectionCoreStore;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-conn-auth-idx-'));
  db = await SqliteDatabase.open(join(dir, 'core.sqlite'));
  store = new SqliteConnectionCoreStore(db);
  await store.migrate();
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('connection_auth_attempts status/created index', () => {
  it('serializes concurrent upgrades from connections-core v9', async () => {
    const upgradeDb = await SqliteDatabase.open(join(dir, 'upgrade.sqlite'));
    try {
      const storeA = new SqliteConnectionCoreStore(upgradeDb);
      const storeB = new SqliteConnectionCoreStore(upgradeDb);
      const migrate = upgradeDb.migrate.bind(upgradeDb);
      const previousSchema = vi
        .spyOn(upgradeDb, 'migrate')
        .mockImplementation(async (domain, version, steps) => {
          if (domain !== 'connections-core' || version <= 9) await migrate(domain, version, steps);
        });
      try {
        await storeA.migrate();
      } finally {
        previousSchema.mockRestore();
      }

      const versionQuery = 'SELECT version FROM keeco_schema_versions WHERE domain=?';
      expect((await upgradeDb.query(versionQuery, ['connections-core'])).rows).toEqual([
        { version: 9 }
      ]);
      const second = new AsyncLocalStorage<boolean>();
      const query = upgradeDb.query.bind(upgradeDb);
      const first = storeA.migrate();
      const delayedRead = vi.spyOn(upgradeDb, 'query').mockImplementation(async (sql, params) => {
        const result = await query(sql, params);
        // Without an initializer lock, B reads v9 but tries to reapply it after A commits v10.
        if (second.getStore() && sql === versionQuery && params?.[0] === 'connections-core')
          await first;
        return result;
      });
      try {
        await Promise.all([first, second.run(true, () => storeB.migrate())]);
      } finally {
        delayedRead.mockRestore();
      }
      expect((await upgradeDb.query(versionQuery, ['connections-core'])).rows).toEqual([
        { version: 10 }
      ]);
    } finally {
      await upgradeDb.close();
    }
  });

  it('uses connection_auth_attempts_status_created without temp sorting', async () => {
    const indexes = await db.query(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='connection_auth_attempts'"
    );
    expect(indexes.rows.map((row) => row.name)).toContain(
      'connection_auth_attempts_status_created'
    );

    const plan = await db.query(
      "EXPLAIN QUERY PLAN SELECT * FROM connection_auth_attempts WHERE status='pending' ORDER BY created_at, id"
    );
    const details = plan.rows.map((row) => String(row.detail)).join(' | ');
    expect(details).toContain('USING INDEX connection_auth_attempts_status_created');
    expect(details).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    // Sanity check live pending attempt retrieval with mixed statuses.
    const expiredId = newEntityId();
    const pendingId = newEntityId();
    await db.transaction([
      {
        sql: `INSERT INTO connection_auth_attempts(
          id, tenant_id, user_id, initiator_kind, provider_id, auth_method,
          requested_scopes, state_hash, status, expires_at, created_at, updated_at
        ) VALUES(?, 't1', 'u1', 'user', 'feishu', 'oauth_authorization_code',
          '[]', ?, ?, ?, ?, ?)`,
        params: [
          expiredId,
          'hash-expired',
          'expired',
          '2026-11-24T00:00:00.000Z',
          '2026-11-24T00:00:00.000Z',
          '2026-11-24T00:00:00.000Z'
        ]
      },
      {
        sql: `INSERT INTO connection_auth_attempts(
          id, tenant_id, user_id, initiator_kind, provider_id, auth_method,
          requested_scopes, state_hash, status, expires_at, created_at, updated_at
        ) VALUES(?, 't1', 'u1', 'user', 'feishu', 'oauth_authorization_code',
          '[]', ?, ?, ?, ?, ?)`,
        params: [
          pendingId,
          'hash-pending',
          'pending',
          '2026-11-24T01:00:00.000Z',
          '2026-11-24T00:05:00.000Z',
          '2026-11-24T00:05:00.000Z'
        ]
      }
    ]);

    const pending = await store.listPendingAttempts();
    expect(pending.map((row) => row.attemptId)).toEqual([pendingId]);
  });
});
