import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteSyncRuntime,
  type SyncDomainQuery,
  type SyncScope,
  openSqliteSessionStore
} from '@keeco/session';
import { migrateSqliteModelCatalog } from '@keeco/model-gateway';

/**
 * EC-05 runtime assembly (source only; executed by A05 in the isolated gate).
 * A01 should be able to call one factory instead of wiring five domains, two
 * stores, the command façade and the status view by hand.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

let dir: string;
let db: SqliteDatabase;

const query: SyncDomainQuery = (sql, params) =>
  db.query(sql, [...params]).then((result) => result.rows as Record<string, unknown>[]);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-runtime-'));
  db = await SqliteDatabase.open(join(dir, 'runtime.db'));
  await openSqliteSessionStore(db);
  await migrateSqliteModelCatalog(db);
  await db.transaction([
    {
      sql: `CREATE TABLE artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
        media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, digest TEXT,
        status TEXT NOT NULL, created_by TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    },
    {
      sql: `CREATE TABLE document_revisions (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL, content_digest TEXT NOT NULL, format TEXT NOT NULL,
        source_name TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, document_id, version))`
    },
    {
      sql: `CREATE TABLE memory_records (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
        enabled INTEGER NOT NULL, deleted INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
    },
    {
      sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at) VALUES ('s1','t1','w1','u1','one','1970-01-01T00:00:01.000Z','1970-01-01T00:00:01.000Z')`
    }
  ]);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('openSqliteSyncRuntime', () => {
  it('returns a working command façade and status view over the one owner', async () => {
    const runtime = await openSqliteSyncRuntime({
      database: db,
      domains: { query, placeholder: () => '?' }
    });
    const status = await runtime.service.status(scope, 'cp');
    expect(status.hasCursor).toBe(false);
    expect(status.authorizationGeneration).toBe('0');

    const page = await runtime.service.snapshotPage<{ id: string }>(scope, null);
    expect(page.page.items.map((item) => item.id)).toEqual(['s1']);
    expect(page.complete).toBe(true);

    const view = await runtime.status.describe({
      scope,
      checkpoints: [{ id: 'cp', resourceId: 's1' }]
    });
    expect(view.checkpoints[0]).toMatchObject({ hasCursor: false });
    expect(view.authorizationGeneration).toBe('0');
  });

  it('registers the memory domain only when its authority is provided', async () => {
    const withoutMemory = await openSqliteSyncRuntime({
      database: db,
      domains: { query, placeholder: () => '?' }
    });
    await expect(
      withoutMemory.service.snapshotPage({ ...scope, resourceKind: 'memory' }, null)
    ).rejects.toThrow(/No sync domain registered for memory/);

    const withMemory = await openSqliteSyncRuntime({
      database: db,
      domains: {
        query,
        placeholder: () => '?',
        memory: { visibleScopes: async () => [] }
      }
    });
    const memoryPage = await withMemory.service.snapshotPage(
      { ...scope, resourceKind: 'memory' },
      null
    );
    expect(memoryPage.page.items).toEqual([]);
  });

  it('registers only the kinds the host declares it can serve', async () => {
    // A host without the artifact projection must refuse the kind explicitly,
    // never advertise a domain that would fail on every pull.
    const onlySession = await openSqliteSyncRuntime({
      database: db,
      domains: { query, placeholder: () => '?', kinds: ['session'] }
    });
    await expect(
      onlySession.service.snapshotPage({ ...scope, resourceKind: 'artifact' }, null)
    ).rejects.toThrow(/No sync domain registered for artifact/);

    // Listing `memory` without its visibility authority is still a wiring
    // mistake; the kind stays unregistered instead of serving an empty stream.
    const memoryWithoutAuthority = await openSqliteSyncRuntime({
      database: db,
      domains: { query, placeholder: () => '?', kinds: ['session', 'memory'] }
    });
    await expect(
      memoryWithoutAuthority.service.snapshotPage({ ...scope, resourceKind: 'memory' }, null)
    ).rejects.toThrow(/No sync domain registered for memory/);
  });
});
