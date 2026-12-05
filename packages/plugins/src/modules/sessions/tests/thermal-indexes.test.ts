import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteLocalOwnerStore } from '@keeco/identity';
import { SqliteRunBindingPort, SqliteSessionStore, SqliteSyncReplicas } from '@keeco/session';
import { SqliteDatabase, type SqliteValue } from '@keeco/storage/local';
import { SqliteGenuiStore } from '../../interactions/genui/src/sqlite.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function explainDetails(db: SqliteDatabase, sql: string, params?: SqliteValue[]) {
  const rows = (await db.query(`EXPLAIN QUERY PLAN ${sql}`, params)).rows;
  return rows.map((row) => String(row['detail'] ?? '')).join(' | ');
}

async function openDatabase() {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-session-idx-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, 'sessions.sqlite'));
  cleanups.push(() => db.close());

  await (
    await SqliteLocalOwnerStore.open(db, {
      deviceName: 'Test',
      sessionTtlMs: 60_000,
      sealer: {
        activeKeyId: async () => 'k1',
        seal: async (text) => text,
        unseal: async (text) => text
      }
    })
  ).ensure();
  return db;
}

describe('Sessions, sync-replicas, and GenUI SQLite forward-only indexes', () => {
  it('keeps the replica expiry index out of the v1 local-owner receipt', async () => {
    const db = await openDatabase();
    const replicas = new SqliteSyncReplicas(db);
    await replicas.initialize();

    const receipt = await db.query(
      "SELECT evidence FROM host_owner_migration_receipts WHERE domain='sync_replicas'"
    );
    const { statements } = JSON.parse(String(receipt.rows[0]?.['evidence'])) as {
      statements: { sql: string }[];
    };
    expect(statements).toHaveLength(16);
    expect(statements.every(({ sql }) => !sql.includes('sync_replica_streams_expires_idx'))).toBe(
      true
    );
    expect(
      (
        await db.query(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='sync_replica_streams_expires_idx'"
        )
      ).rows
    ).toEqual([{ name: 'sync_replica_streams_expires_idx' }]);
    expect(
      (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='sync-replicas'"))
        .rows
    ).toEqual([{ version: 3 }]);
  });

  it.each([
    {
      domain: 'sessions',
      previous: 5,
      latest: 10,
      open: (db: SqliteDatabase) => new SqliteSessionStore(db, new SqliteRunBindingPort(db))
    },
    {
      domain: 'sync-replicas',
      previous: 2,
      latest: 3,
      open: (db: SqliteDatabase) => new SqliteSyncReplicas(db)
    }
  ])(
    'serializes concurrent $domain upgrades from v$previous',
    async ({ domain, previous, latest, open }) => {
      const db = await openDatabase();
      const storeA = open(db);
      const storeB = open(db);
      const migrate = db.migrate.bind(db);
      const previousSchema = vi
        .spyOn(db, 'migrate')
        .mockImplementation(async (key, version, steps) => {
          if (key !== domain || version <= previous) await migrate(key, version, steps);
        });
      try {
        await storeA.initialize();
      } finally {
        previousSchema.mockRestore();
      }

      const versionQuery = 'SELECT version FROM keeco_schema_versions WHERE domain=?';
      expect((await db.query(versionQuery, [domain])).rows).toEqual([{ version: previous }]);
      const second = new AsyncLocalStorage<boolean>();
      const query = db.query.bind(db);
      const first = storeA.initialize();
      const delayedRead = vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        const result = await query(sql, params);
        // Without an initializer lock, B reads the old version but attempts its upgrade after A.
        if (second.getStore() && sql === versionQuery && params?.[0] === domain) await first;
        return result;
      });
      try {
        await Promise.all([first, second.run(true, () => storeB.initialize())]);
      } finally {
        delayedRead.mockRestore();
      }
      expect((await db.query(versionQuery, [domain])).rows).toEqual([{ version: latest }]);
    }
  );

  it('installs v10 sessions, v3 sync-replicas, and v2 genui indexes and EXPLAIN QUERY PLAN uses them', async () => {
    const db = await openDatabase();
    const sessions = new SqliteSessionStore(db, new SqliteRunBindingPort(db));
    await sessions.initialize();
    const replicas = new SqliteSyncReplicas(db);
    await replicas.initialize();
    const migrate = db.migrate.bind(db);
    const beforeIndex = vi
      .spyOn(db, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'genui' || version !== 2) await migrate(domain, version, steps);
      });
    await SqliteGenuiStore.open(db);
    beforeIndex.mockRestore();
    const genui = await SqliteGenuiStore.open(db);
    await SqliteGenuiStore.open(db);

    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='sessions'"))
          .rows[0]?.['version']
      )
    ).toBe(10);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='sync-replicas'"))
          .rows[0]?.['version']
      )
    ).toBe(3);
    expect(
      Number(
        (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='genui'"))
          .rows[0]?.['version']
      )
    ).toBe(2);

    expect(
      await explainDetails(
        db,
        `SELECT DISTINCT session_id, tenant_id FROM session_delegations
         WHERE execution_scope IS NOT NULL AND state IN ('pending','dispatched') AND session_id > ?
         ORDER BY session_id LIMIT 50`,
        ['']
      )
    ).toContain('session_delegations_active_outbound_idx');
    expect(
      await explainDetails(
        db,
        `SELECT 1 FROM session_delegations
         WHERE tenant_id=? AND session_id=? AND state IN ('pending','dispatched') AND execution_scope IS NULL LIMIT 1`,
        ['t1', 's1']
      )
    ).toContain('session_delegations_active_local_idx');
    expect(
      await explainDetails(
        db,
        `SELECT intent,result FROM session_controls
         WHERE session_id=? AND tenant_id=? AND intent IS NOT NULL AND result IS NOT NULL AND settled_at IS NULL
         ORDER BY created_at LIMIT 100`,
        ['s1', 't1']
      )
    ).toContain('session_controls_unsettled_idx');
    expect(
      await explainDetails(
        db,
        `SELECT 1 FROM session_events WHERE session_id=? AND type='run.settled' AND event_id=?`,
        ['s1', 'e1']
      )
    ).toContain('session_events_session_type_event_idx');
    expect(
      await explainDetails(
        db,
        `SELECT payload FROM session_events WHERE session_id=? AND type='session.conversation_restored' ORDER BY seq DESC LIMIT 1`,
        ['s1']
      )
    ).toContain('session_events_session_type_seq_idx');
    expect(
      await explainDetails(db, 'SELECT id FROM sync_replica_streams WHERE expires_at<=?', [
        new Date().toISOString()
      ])
    ).toContain('sync_replica_streams_expires_idx');
    const query = vi.spyOn(db, 'query');
    await genui.claimPendingActions(new Date(), 10);
    const [sql, params] = query.mock.calls[0]!;
    query.mockRestore();
    expect(sql).toMatch(/^UPDATE .* RETURNING intent$/);
    const genuiPlan = await explainDetails(db, sql, params);
    expect(genuiPlan).toContain('genui_pending_unprojected_actions_idx');
    expect(genuiPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });
});
