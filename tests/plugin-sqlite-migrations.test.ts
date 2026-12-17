import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteConnectionCoreStore } from '@keeco/connections';
import { newEntityId } from '@keeco/ids';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  openSqliteSyncReplicas,
  type SqlSyncReplicas,
  migrateSqliteSessions
} from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testHost } from './helpers/app-store-preparation.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openDatabase() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-sqlite-migrations-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanups.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  return { db, owner };
}

const schemaVersion = 'SELECT version FROM keeco_schema_versions WHERE domain=?';
const replicaExpiryIndex = 'sync_replica_streams_expires_idx';

async function replicaOwnerReceipt(db: SqliteDatabase, ownerId: string) {
  const { rows } = await db.query('SELECT * FROM host_owner_migration_receipts WHERE domain=?', [
    'sync_replicas'
  ]);
  expect(rows).toEqual([expect.objectContaining({ owner_id: ownerId })]);
  const evidence = JSON.parse(String(rows[0]?.['evidence'])) as {
    statements: { sql: string }[];
  };
  expect(evidence.statements).toHaveLength(16);
  expect(evidence.statements.every(({ sql }) => !sql.includes(replicaExpiryIndex))).toBe(true);
  return rows;
}

async function initializeAtVersion(
  db: SqliteDatabase,
  domain: string,
  previous: number,
  initialize: () => Promise<void>
) {
  const migrate = db.migrate.bind(db);
  const previousSchema = vi.spyOn(db, 'migrate').mockImplementation(async (key, version, steps) => {
    if (key !== domain || version <= previous) await migrate(key, version, steps);
  });
  try {
    await initialize();
  } finally {
    previousSchema.mockRestore();
  }
  expect((await db.query(schemaVersion, [domain])).rows).toEqual([{ version: previous }]);
}

it('indexes existing successful project writes and edits without a timeline replay', async () => {
  const { db } = await openDatabase();
  await initializeAtVersion(db, 'sessions', 16, () => migrateSqliteSessions(db));
  for (const [index, [tool, status]] of [
    ['project.files.write', 'succeeded'],
    ['project.files.edit', 'succeeded'],
    ['project.files.write', 'failed'],
    ['project.files.read', 'succeeded'],
    ['workspace.files.write', 'succeeded'],
    ['workspace.files.edit', 'succeeded'],
    ['workspace.files.write', 'failed']
  ].entries()) {
    await db.query(
      "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES (?,'session','tenant','call',?,?)",
      [String(index), JSON.stringify({ tool, status }), new Date().toISOString()]
    );
  }
  await migrateSqliteSessions(db);
  const query =
    'SELECT id FROM session_items WHERE tenant_id=? AND session_id=? AND workspace_file_receipt ORDER BY through_seq';
  expect((await db.query(query, ['tenant', 'session'])).rows.map((row) => row.id).sort()).toEqual([
    '0',
    '1',
    '4',
    '5'
  ]);
  expect((await db.query('EXPLAIN QUERY PLAN ' + query, ['tenant', 'session'])).rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        detail: expect.stringContaining('session_workspace_file_receipt_idx')
      })
    ])
  );
});

describe.each([
  {
    domain: 'sync-replicas',
    previous: 2,
    latest: 3,
    open(db: SqliteDatabase) {
      return async () => {
        await openSqliteSyncReplicas(db);
      };
    }
  },
  {
    domain: 'sessions',
    previous: 9,
    latest: 18,
    open(db: SqliteDatabase) {
      return () => migrateSqliteSessions(db);
    }
  },
  {
    domain: 'connections-core',
    previous: 9,
    latest: 10,
    open(db: SqliteDatabase) {
      return async () => {
        await openSqliteConnectionCoreStore(db);
      };
    }
  }
])('$domain SQLite migrations', ({ domain, previous, latest, open }) => {
  it('serializes concurrent first opens', async () => {
    const { db, owner } = await openDatabase();
    await Promise.all([open(db)(), open(db)()]);
    expect((await db.query(schemaVersion, [domain])).rows).toEqual([{ version: latest }]);
    if (domain === 'sync-replicas') await replicaOwnerReceipt(db, owner.ownerId);
  });

  it(`serializes concurrent upgrades from v${previous}`, async () => {
    const { db } = await openDatabase();
    const initialize = open(db);
    await initializeAtVersion(db, domain, previous, initialize);

    const second = new AsyncLocalStorage<boolean>();
    const query = db.query.bind(db);
    const first = initialize();
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      const result = await query(sql, params);
      // Without coordination, the second initializer can read the old version and
      // try to apply its stale migration plan after the first initializer commits.
      if (second.getStore() && sql === schemaVersion && params?.[0] === domain) await first;
      return result;
    });
    await Promise.all([first, second.run(true, open(db))]);
    expect((await db.query(schemaVersion, [domain])).rows).toEqual([{ version: latest }]);
  });
});

it('adds replica expiry in v3 without changing the v1 local-owner receipt', async () => {
  const { db, owner } = await openDatabase();
  let replicas!: SqlSyncReplicas;
  const receiptVersionSql = 'SELECT version, checksum FROM keeco_domain_migrations WHERE domain=?';
  const receiptDomain = 'local-owner-sync_replicas';
  const indexSql = "SELECT name FROM sqlite_master WHERE type='index' AND name=?";

  // A v2 database already has the local-owner receipt, but not the expiry index.
  await initializeAtVersion(db, 'sync-replicas', 2, async () => {
    replicas = await openSqliteSyncReplicas(db);
  });
  expect((await db.query(indexSql, [replicaExpiryIndex])).rows).toEqual([]);
  const stream = await replicas.ensure({
    ownerId: owner.ownerId,
    sourceDeviceId: newEntityId(),
    grantId: newEntityId(),
    kind: 'session',
    expiresAt: '2026-11-27T00:00:00.000Z'
  });
  const receipt = await replicaOwnerReceipt(db, owner.ownerId);
  const receiptVersion = (await db.query(receiptVersionSql, [receiptDomain])).rows;
  expect(receiptVersion).toEqual([{ version: 1, checksum: expect.any(String) }]);

  await openSqliteSyncReplicas(db);
  const reopened = await openSqliteSyncReplicas(db);
  expect(await reopened.get(owner.ownerId, stream.sourceDeviceId, stream.grantId)).toEqual(stream);
  expect((await db.query(schemaVersion, ['sync-replicas'])).rows).toEqual([{ version: 3 }]);
  expect((await db.query(indexSql, [replicaExpiryIndex])).rows).toEqual([
    { name: replicaExpiryIndex }
  ]);
  expect(await replicaOwnerReceipt(db, owner.ownerId)).toEqual(receipt);
  expect((await db.query(receiptVersionSql, [receiptDomain])).rows).toEqual(receiptVersion);
});

it('filters a scoped preparation claim in SQLite before loading operation records', async () => {
  const { db, owner: localOwner } = await openDatabase();
  const owner = { kind: 'local-owner' as const, id: localOwner.ownerId };
  const catalog = await openSqliteAppStoreCatalog(db);
  const store = await openSqliteAppStoreInstallations(db);
  const item = await catalog.createItem(owner, {
    kind: 'skill',
    name: 'Scoped claim fixture',
    summary: '',
    publisherName: 'Owner',
    visibility: 'owner'
  });
  const version = await catalog.appendVersion(owner, item.id, {
    label: '1',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
  });
  await catalog.publish(owner, item.id, version.id, 0);
  const enqueue = async (key: string) => {
    const plan = await store.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [],
        installationId: null
      },
      testHost
    );
    return store.commit(owner, plan.id, key);
  };
  const unrelated = await enqueue('unrelated');
  const selected = await enqueue('selected');
  const query = vi.spyOn(db, 'query');
  const scope = {
    owner,
    target: testHost,
    supported: [{ itemId: item.id, versionId: version.id }]
  };
  expect(await store.claimPreparation(10_000, scope, selected.installation.id)).toMatchObject({
    id: selected.operation.id,
    phase: 'preparing'
  });
  const candidate = query.mock.calls.findIndex(([sql]) =>
    sql.startsWith('SELECT o.record_json FROM')
  );
  expect(query.mock.calls[candidate]?.slice(0, 2)).toEqual([
    expect.stringContaining('o.installation_id=?'),
    expect.arrayContaining([selected.installation.id])
  ]);
  const loaded = (await query.mock.results[candidate]!.value) as {
    rows: { record_json: string }[];
  };
  expect(loaded.rows.map((row) => JSON.parse(row.record_json).id)).toEqual([selected.operation.id]);
  expect(await store.getOperation(owner, unrelated.operation.id)).toEqual(unrelated.operation);
});

it('verifies the v6 sessions migration checksum before applying v7', async () => {
  const { db } = await openDatabase();
  // Seed a v6 schema receipt whose recorded v6 checksum does not match migration 6.
  await migrateSqliteSessions(db);
  await db.query("UPDATE keeco_schema_versions SET version = 6 WHERE domain = 'sessions'");
  await db.query(
    "UPDATE keeco_domain_migrations SET checksum = 'tampered-v6-checksum' WHERE domain = 'sessions' AND version = 6"
  );
  await expect(migrateSqliteSessions(db)).rejects.toThrow('sqlite_migration_checksum_mismatch');
});
