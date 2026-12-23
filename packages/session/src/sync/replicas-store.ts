import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  applyDomainMigrations,
  sqliteEngine,
  type EngineStatement,
  type StorageEngine
} from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import type { SessionSqliteDatabase } from '../sqlite.js';
import type { SyncChange, SyncResourceKind } from './types.js';

export interface SyncReplicaStream {
  id: string;
  ownerId: string;
  sourceDeviceId: string;
  grantId: string;
  kind: SyncResourceKind;
  cursor: string | null;
  snapshotCursor: string | null;
  snapshotId: string | null;
  phase: 'snapshot' | 'active';
  ackPending: boolean;
  ackFrom: string | null;
  expiresAt: string;
}
export async function openSqliteSyncReplicas(
  database: SessionSqliteDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<SqlSyncReplicas> {
  await database.coordinate('sync-replicas:initialize', async () => {
    const current = Number(
      (
        await database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'sync-replicas'
        ])
      ).rows[0]?.['version'] ?? 0
    );
    if (current <= 2)
      await applyDomainMigrations(database, 'sync-replicas', [
        {
          version: 1,
          statements: [
            {
              script: true,
              sql: `
      CREATE TABLE sync_replica_streams (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, source_device_id TEXT NOT NULL, grant_id TEXT NOT NULL,
        resource_kind TEXT NOT NULL, cursor TEXT, snapshot_cursor TEXT, snapshot_id TEXT,
        phase TEXT NOT NULL, ack_pending INTEGER NOT NULL DEFAULT 0, ack_from TEXT, expires_at TEXT NOT NULL,
        UNIQUE(account_id,source_device_id,grant_id));
      CREATE TABLE sync_replica_items (
        stream_id TEXT NOT NULL REFERENCES sync_replica_streams(id), resource_id TEXT NOT NULL,
        version TEXT NOT NULL, body TEXT, deleted INTEGER NOT NULL, staging INTEGER NOT NULL,
        PRIMARY KEY(stream_id,resource_id,staging));
    `
            }
          ]
        },
        {
          version: 2,
          statements: [
            {
              sql: `CREATE TABLE sync_independent_imports (
        account_id TEXT NOT NULL, source_key TEXT NOT NULL, resource_id TEXT NOT NULL,
        source_device_id TEXT NOT NULL, source_resource_id TEXT NOT NULL, source_version TEXT NOT NULL,
        source_digest TEXT NOT NULL, resource_kind TEXT NOT NULL, PRIMARY KEY(account_id,source_key))`
            }
          ]
        }
      ]);
    await migrateLocalOwnerTables(database, 'sync_replicas', [
      { table: 'sync_replica_streams', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
      { table: 'sync_independent_imports', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    // The local-owner rebuild records existing indexes in its v1 receipt.
    await database.migrate('sync-replicas', 3, [
      {
        sql: 'CREATE INDEX IF NOT EXISTS sync_replica_streams_expires_idx ON sync_replica_streams(expires_at)'
      }
    ]);
  });
  return new SqlSyncReplicas(sqliteEngine(database));
}

/** Read-only projections in the original sync owner. Never writes a business resource or Run. */
export class SqlSyncReplicas {
  constructor(readonly engine: StorageEngine) {}
  async get(
    ownerId: string,
    sourceDeviceId: string,
    grantId: string
  ): Promise<SyncReplicaStream | null> {
    const r = (
      await this.engine.query(
        'SELECT * FROM sync_replica_streams WHERE owner_id=? AND source_device_id=? AND grant_id=?',
        [ownerId, sourceDeviceId, grantId]
      )
    ).rows[0];
    if (!r) return null;
    return {
      id: String(r.id),
      ownerId,
      sourceDeviceId,
      grantId,
      kind: r.resource_kind as SyncResourceKind,
      cursor: r.cursor == null ? null : String(r.cursor),
      snapshotCursor: r.snapshot_cursor == null ? null : String(r.snapshot_cursor),
      snapshotId: r.snapshot_id == null ? null : String(r.snapshot_id),
      phase: r.phase as 'snapshot' | 'active',
      ackPending: Number(r.ack_pending) === 1,
      ackFrom: r.ack_from == null ? null : String(r.ack_from),
      expiresAt: String(r.expires_at)
    };
  }
  async ensure(
    input: Pick<SyncReplicaStream, 'ownerId' | 'sourceDeviceId' | 'grantId' | 'kind' | 'expiresAt'>
  ) {
    await this.engine.query(
      "INSERT INTO sync_replica_streams(id,owner_id,source_device_id,grant_id,resource_kind,phase,expires_at) VALUES(?,?,?,?,?,'snapshot',?) ON CONFLICT(owner_id,source_device_id,grant_id) DO NOTHING",
      [
        newEntityId(),
        input.ownerId,
        input.sourceDeviceId,
        input.grantId,
        input.kind,
        input.expiresAt
      ]
    );
    return (await this.get(input.ownerId, input.sourceDeviceId, input.grantId))!;
  }
  async snapshot(
    stream: SyncReplicaStream,
    page: {
      snapshotId: string;
      items: readonly { id: string; lifecycle?: unknown; status?: unknown; deleted?: unknown }[];
      cursor: string;
      complete: boolean;
      expiresAt: string;
    }
  ) {
    if (stream.phase !== 'snapshot' || (stream.snapshotId && stream.snapshotId !== page.snapshotId))
      throw new Error('sync_replica_snapshot_conflict');
    const statements: EngineStatement[] = [
      {
        sql: "SELECT id FROM sync_replica_streams WHERE id=? AND phase='snapshot' AND (snapshot_cursor=? OR (snapshot_cursor IS NULL AND CAST(? AS TEXT) IS NULL))",
        params: [stream.id, stream.snapshotCursor, stream.snapshotCursor],
        expectRows: 1
      }
    ];
    for (const item of page.items)
      statements.push({
        sql: 'INSERT INTO sync_replica_items(stream_id,resource_id,version,body,deleted,staging) VALUES(?,?,?,?,?,1) ON CONFLICT(stream_id,resource_id,staging) DO UPDATE SET version=excluded.version,body=excluded.body,deleted=excluded.deleted',
        params: [
          stream.id,
          item.id,
          page.snapshotId,
          JSON.stringify(item),
          item.lifecycle === 'tombstoned' || item.status === 'deleted' || item.deleted === true
            ? 1
            : 0
        ]
      });
    if (page.complete)
      statements.push(
        {
          sql: 'DELETE FROM sync_replica_items WHERE stream_id=? AND staging=0',
          params: [stream.id]
        },
        {
          sql: 'UPDATE sync_replica_items SET staging=0 WHERE stream_id=? AND staging=1',
          params: [stream.id]
        },
        {
          sql: "UPDATE sync_replica_streams SET phase='active',cursor=?,snapshot_cursor=NULL,snapshot_id=?,ack_pending=1,ack_from=NULL,expires_at=? WHERE id=?",
          params: [page.cursor, page.snapshotId, page.expiresAt, stream.id]
        }
      );
    else
      statements.push({
        sql: 'UPDATE sync_replica_streams SET snapshot_cursor=?,snapshot_id=?,expires_at=? WHERE id=?',
        params: [page.cursor, page.snapshotId, page.expiresAt, stream.id]
      });
    await this.engine.transaction(statements);
  }
  async incremental(
    stream: SyncReplicaStream,
    changes: readonly SyncChange[],
    next: string,
    expiresAt: string
  ) {
    const statements: EngineStatement[] = [
      {
        sql: "SELECT id FROM sync_replica_streams WHERE id=? AND phase='active' AND (cursor=? OR (cursor IS NULL AND CAST(? AS TEXT) IS NULL)) AND ack_pending=0",
        params: [stream.id, stream.cursor, stream.cursor],
        expectRows: 1
      }
    ];
    for (const change of changes)
      statements.push({
        sql: 'INSERT INTO sync_replica_items(stream_id,resource_id,version,body,deleted,staging) VALUES(?,?,?,?,?,0) ON CONFLICT(stream_id,resource_id,staging) DO UPDATE SET version=excluded.version,body=excluded.body,deleted=excluded.deleted',
        params: [
          stream.id,
          change.resourceId,
          change.version,
          change.kind === 'delete' ? null : JSON.stringify(change.item),
          change.kind === 'delete' ? 1 : 0
        ]
      });
    statements.push({
      sql: 'UPDATE sync_replica_streams SET cursor=?,ack_from=?,ack_pending=1,expires_at=? WHERE id=?',
      params: [next, stream.cursor, expiresAt, stream.id]
    });
    await this.engine.transaction(statements);
  }
  async acknowledged(stream: SyncReplicaStream) {
    await this.engine.query(
      'UPDATE sync_replica_streams SET ack_pending=0,ack_from=NULL WHERE id=? AND cursor=?',
      [stream.id, stream.cursor]
    );
  }
  async rebuild(stream: SyncReplicaStream) {
    await this.engine.transaction([
      {
        sql: 'DELETE FROM sync_replica_items WHERE stream_id=? AND staging=1',
        params: [stream.id]
      },
      {
        sql: "UPDATE sync_replica_streams SET phase='snapshot',snapshot_cursor=NULL,snapshot_id=NULL,ack_pending=0,ack_from=NULL,cursor=NULL WHERE id=?",
        params: [stream.id]
      }
    ]);
  }
  async read(stream: SyncReplicaStream, now: string) {
    const live = await this.get(stream.ownerId, stream.sourceDeviceId, stream.grantId);
    if (!live || live.phase !== 'active' || live.expiresAt <= now)
      throw new Error('sync_replica_unavailable');
    const rows = (
      await this.engine.query(
        'SELECT body FROM sync_replica_items WHERE stream_id=? AND staging=0 AND deleted=0 ORDER BY resource_id LIMIT 32',
        [live.id]
      )
    ).rows;
    return rows.map((r) => JSON.parse(String(r.body)) as unknown);
  }
  async sweep(now: string) {
    await this.engine.transaction([
      {
        sql: 'DELETE FROM sync_replica_items WHERE stream_id IN (SELECT id FROM sync_replica_streams WHERE expires_at<=?)',
        params: [now]
      },
      { sql: 'DELETE FROM sync_replica_streams WHERE expires_at<=?', params: [now] }
    ]);
  }
}
