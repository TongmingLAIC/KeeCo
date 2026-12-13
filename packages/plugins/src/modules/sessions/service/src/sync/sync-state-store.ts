import { applyDomainMigrations, defineTable, sqliteEngine } from '@keeco/storage/driver';
import type {
  DomainMigrationDatabase,
  EngineStatement,
  EngineValue,
  StorageEngine
} from '@keeco/storage/driver';
import { SyncError } from './types.js';
import type {
  SyncCursorRef,
  SyncPendingIntent,
  SyncPendingOutcome,
  SyncPrincipal,
  SyncResourceKind,
  SyncScope,
  SyncStateStore,
  SyncTombstone
} from './types.js';

export const syncCursorsTable = defineTable({
  name: 'sync_cursors',
  columns: {
    tenant_id: { type: 'text' },
    principal_type: { type: 'text' },
    principal_id: { type: 'text' },
    resource_kind: { type: 'text' },
    resource_id: { type: 'text' },
    checkpoint_id: { type: 'text' },
    cursor: { type: 'text' },
    updated_at: { type: 'timestamp' }
  },
  unique: [
    ['tenant_id', 'principal_type', 'principal_id', 'resource_kind', 'resource_id', 'checkpoint_id']
  ]
});

export const syncTombstonesTable = defineTable({
  name: 'sync_tombstones',
  columns: {
    tenant_id: { type: 'text' },
    resource_kind: { type: 'text' },
    resource_id: { type: 'text' },
    version: { type: 'text' },
    deleted_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'resource_kind', 'resource_id']],
  indexes: [
    { name: 'sync_tombstones_expiry_idx', columns: ['tenant_id', 'resource_kind', 'expires_at'] }
  ]
});

export const syncPendingOpsTable = defineTable({
  name: 'sync_pending_ops',
  columns: {
    tenant_id: { type: 'text' },
    request_key: { type: 'text' },
    digest: { type: 'text' },
    resource_kind: { type: 'text' },
    resource_id: { type: 'text' },
    operation: { type: 'text' },
    payload: { type: 'json' },
    created_at: { type: 'timestamp' },
    authorization_generation: { type: 'text', nullable: true },
    outcome: { type: 'text', nullable: true },
    result: { type: 'json', nullable: true },
    settled_at: { type: 'timestamp', nullable: true },
    principal_type: { type: 'text', nullable: true },
    principal_id: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'request_key']],
  indexes: [{ name: 'sync_pending_open_idx', columns: ['tenant_id', 'settled_at', 'created_at'] }]
});

export const syncAuthorizationsTable = defineTable({
  name: 'sync_authorizations',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    generation: { type: 'integer' },
    updated_at: { type: 'timestamp' }
  }
});

type Row = Record<string, EngineValue>;

const text = (value: EngineValue | undefined): string => String(value ?? '');
const instant = (value: string | Date): string => new Date(value).toISOString();
const time = (value: EngineValue | undefined): string => {
  if (value == null) throw new Error('Missing sync timestamp');
  return instant(text(value));
};
const parseJson = (value: EngineValue | undefined): unknown =>
  typeof value === 'string' && value !== '' ? (JSON.parse(value) as unknown) : null;
const present = (value: EngineValue | undefined): boolean => value !== null && value !== undefined;

const intentFromRow = (row: Row): SyncPendingIntent => {
  const outcome = present(row['settled_at'])
    ? {
        status: text(row['outcome']) as SyncPendingOutcome['status'],
        ...(present(row['result']) ? { result: parseJson(row['result']) } : {}),
        settledAt: time(row['settled_at'])
      }
    : undefined;
  return {
    requestKey: text(row['request_key']),
    digest: text(row['digest']),
    resourceKind: text(row['resource_kind']) as SyncResourceKind,
    resourceId: text(row['resource_id']),
    operation: text(row['operation']) === 'delete' ? 'delete' : 'upsert',
    payload: parseJson(row['payload']),
    createdAt: time(row['created_at']),
    ...(present(row['authorization_generation'])
      ? { authorizationGeneration: text(row['authorization_generation']) }
      : {}),
    ...(present(row['principal_type']) && present(row['principal_id'])
      ? {
          principal: {
            type: text(row['principal_type']) as SyncPrincipal['type'],
            id: text(row['principal_id'])
          }
        }
      : {}),
    ...(outcome ? { settled: outcome } : {})
  };
};

const scopeKey = (scope: SyncScope, checkpointId: string): EngineValue[] => [
  scope.tenantId,
  scope.principal.type,
  scope.principal.id,
  scope.resourceKind,
  scope.resourceId,
  checkpointId
];

const SCOPE_FILTER = `tenant_id=? AND principal_type=? AND principal_id=?
  AND resource_kind=? AND resource_id=? AND checkpoint_id=?`;

/**
 * Bumps a tenant's authorization generation in one statement, so concurrent
 * revocations each advance it. A handoff batches it with its activation.
 */
export function advanceSyncAuthorization(tenantId: string, now: Date): EngineStatement {
  return {
    sql: `INSERT INTO sync_authorizations (tenant_id,generation,updated_at) VALUES (?,1,?)
      ON CONFLICT (tenant_id) DO UPDATE SET
        generation=sync_authorizations.generation+1, updated_at=excluded.updated_at
      RETURNING generation`,
    params: [tenantId, now.toISOString()],
    expectRows: 1
  };
}

/**
 * Durable sync state: CAS-committed opaque cursors, tombstones, insert-once
 * offline intents and per-tenant authorization generations. Every mutation
 * is one conditional statement, so two hosts racing the same key cannot both
 * succeed.
 */
export class SqlSyncStateStore implements SyncStateStore {
  constructor(private readonly engine: StorageEngine) {}

  async readCursor(scope: SyncScope, checkpointId: string): Promise<string | null> {
    return (await this.cursorState(scope, checkpointId))?.cursor ?? null;
  }

  async cursorState(
    scope: SyncScope,
    checkpointId: string
  ): Promise<{ cursor: string; updatedAt: Date } | null> {
    const row = (
      await this.engine.query(
        `SELECT cursor, updated_at FROM sync_cursors WHERE ${SCOPE_FILTER}`,
        scopeKey(scope, checkpointId)
      )
    ).rows[0];
    return row
      ? { cursor: text(row['cursor']), updatedAt: new Date(time(row['updated_at'])) }
      : null;
  }

  /**
   * Compare-and-swap on the exact opaque string. `expected === null` means the
   * caller believes no cursor exists yet; any existing row is then stale.
   */
  async commitCursor(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string,
    now: Date
  ): Promise<'committed' | 'stale'> {
    const key = scopeKey(scope, checkpointId);
    const result =
      expected === null
        ? await this.engine.query(
            `INSERT INTO sync_cursors
              (tenant_id,principal_type,principal_id,resource_kind,resource_id,checkpoint_id,cursor,updated_at)
              VALUES (?,?,?,?,?,?,?,?)
              ON CONFLICT (tenant_id,principal_type,principal_id,resource_kind,resource_id,checkpoint_id)
              DO NOTHING`,
            [...key, next, now.toISOString()]
          )
        : await this.engine.query(
            `UPDATE sync_cursors SET cursor=?, updated_at=? WHERE ${SCOPE_FILTER} AND cursor=?`,
            [next, now.toISOString(), ...key, expected]
          );
    return result.changes > 0 ? 'committed' : 'stale';
  }

  async deleteCursor(scope: SyncScope, checkpointId: string): Promise<boolean> {
    const result = await this.engine.query(
      `DELETE FROM sync_cursors WHERE ${SCOPE_FILTER}`,
      scopeKey(scope, checkpointId)
    );
    return result.changes > 0;
  }

  /** The filter is the primary-key prefix: another principal's cursors are unreachable. */
  async listCursors(
    tenantId: string,
    principal: SyncPrincipal,
    limit: number
  ): Promise<SyncCursorRef[]> {
    const { rows } = await this.engine.query(
      `SELECT resource_kind, resource_id, checkpoint_id, updated_at FROM sync_cursors
       WHERE tenant_id=? AND principal_type=? AND principal_id=?
       ORDER BY resource_kind, resource_id, checkpoint_id LIMIT ?`,
      [tenantId, principal.type, principal.id, Math.max(1, limit)]
    );
    return rows.map((row) => ({
      resourceKind: text(row['resource_kind']) as SyncResourceKind,
      resourceId: text(row['resource_id']),
      checkpointId: text(row['checkpoint_id']),
      updatedAt: time(row['updated_at'])
    }));
  }

  async recordTombstone(tombstone: SyncTombstone): Promise<void> {
    await this.engine.query(
      `INSERT INTO sync_tombstones
        (tenant_id,resource_kind,resource_id,version,deleted_at,expires_at)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT (tenant_id,resource_kind,resource_id) DO UPDATE SET
          version=excluded.version, deleted_at=excluded.deleted_at,
          expires_at=excluded.expires_at`,
      [
        tombstone.tenantId,
        tombstone.resourceKind,
        tombstone.resourceId,
        tombstone.version,
        instant(tombstone.deletedAt),
        instant(tombstone.expiresAt)
      ]
    );
  }

  async listTombstones(
    tenantId: string,
    resourceKind: SyncResourceKind,
    since: string,
    limit: number
  ): Promise<SyncTombstone[]> {
    const { rows } = await this.engine.query(
      `SELECT tenant_id, resource_kind, resource_id, version, deleted_at, expires_at
       FROM sync_tombstones
       WHERE tenant_id=? AND resource_kind=? AND deleted_at>=?
       ORDER BY deleted_at, resource_id LIMIT ?`,
      [tenantId, resourceKind, instant(since), Math.max(1, limit)]
    );
    return rows.map((row) => ({
      tenantId: text(row['tenant_id']),
      resourceKind: text(row['resource_kind']) as SyncResourceKind,
      resourceId: text(row['resource_id']),
      version: text(row['version']),
      deletedAt: time(row['deleted_at']),
      expiresAt: time(row['expires_at'])
    }));
  }

  async sweepTombstones(before: Date): Promise<number> {
    const result = await this.engine.query('DELETE FROM sync_tombstones WHERE expires_at<?', [
      before.toISOString()
    ]);
    return result.changes;
  }

  async findIntent(tenantId: string, requestKey: string): Promise<SyncPendingIntent | null> {
    const row = (
      await this.engine.query(
        'SELECT * FROM sync_pending_ops WHERE tenant_id=? AND request_key=?',
        [tenantId, requestKey]
      )
    ).rows[0];
    return row ? intentFromRow(row) : null;
  }

  /**
   * Insert-once. A different digest under the same key is never overwritten;
   * the caller re-reads and enforces digest equality.
   */
  async saveIntent(tenantId: string, intent: SyncPendingIntent): Promise<'saved' | 'conflict'> {
    const result = await this.engine.query(
      `INSERT INTO sync_pending_ops
        (tenant_id,request_key,digest,resource_kind,resource_id,operation,payload,created_at,authorization_generation,principal_type,principal_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT (tenant_id,request_key) DO NOTHING`,
      [
        tenantId,
        intent.requestKey,
        intent.digest,
        intent.resourceKind,
        intent.resourceId,
        intent.operation,
        JSON.stringify(intent.payload ?? null),
        instant(intent.createdAt),
        intent.authorizationGeneration ?? null,
        intent.principal?.type ?? null,
        intent.principal?.id ?? null
      ]
    );
    return result.changes > 0 ? 'saved' : 'conflict';
  }

  /** Settling is idempotent: an already-settled intent keeps its first fact. */
  async settleIntent(
    tenantId: string,
    requestKey: string,
    outcome: SyncPendingOutcome,
    principal?: SyncPrincipal
  ): Promise<SyncPendingIntent | null> {
    const existing = await this.findIntent(tenantId, requestKey);
    if (existing && principal) {
      // An absent or foreign attribution would drop the survivor's queued write during a claim.
      if (
        !existing.principal ||
        existing.principal.type !== principal.type ||
        existing.principal.id !== principal.id
      )
        throw new SyncError(
          'sync_intent_principal_mismatch',
          403,
          'Intent was not queued by the principal settling it'
        );
    }
    await this.engine.query(
      `UPDATE sync_pending_ops SET outcome=?, result=?, settled_at=?
        WHERE tenant_id=? AND request_key=? AND settled_at IS NULL`,
      [
        outcome.status,
        outcome.result === undefined ? null : JSON.stringify(outcome.result),
        instant(outcome.settledAt),
        tenantId,
        requestKey
      ]
    );
    return this.findIntent(tenantId, requestKey);
  }

  async listOpenIntents(
    tenantId: string,
    limit: number,
    principal?: SyncPrincipal
  ): Promise<SyncPendingIntent[]> {
    const bounded = Math.max(1, limit);
    const { rows } = principal
      ? await this.engine.query(
          `SELECT * FROM sync_pending_ops
           WHERE tenant_id=? AND settled_at IS NULL AND principal_type=? AND principal_id=?
           ORDER BY created_at, request_key LIMIT ?`,
          [tenantId, principal.type, principal.id, bounded]
        )
      : await this.engine.query(
          `SELECT * FROM sync_pending_ops
           WHERE tenant_id=? AND settled_at IS NULL
           ORDER BY created_at, request_key LIMIT ?`,
          [tenantId, bounded]
        );
    return rows.map(intentFromRow);
  }

  async authorizationGeneration(tenantId: string): Promise<string> {
    const row = (
      await this.engine.query('SELECT generation FROM sync_authorizations WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    return String(row ? Number(row['generation']) : 0);
  }

  async bumpAuthorization(tenantId: string, now: Date): Promise<string> {
    const [result] = await this.engine.transaction([advanceSyncAuthorization(tenantId, now)]);
    return String(Number(result!.rows[0]!['generation']));
  }
}

type SyncSqliteDatabase = DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0];

/** A SQLite host creates its sync schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSyncStateStore(db: SyncSqliteDatabase): Promise<SqlSyncStateStore> {
  await applyDomainMigrations(db, 'sync', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_cursors (
          tenant_id TEXT NOT NULL,
          principal_type TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          checkpoint_id TEXT NOT NULL,
          cursor TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id)
        )`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_tombstones (
          tenant_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version TEXT NOT NULL,
          deleted_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, resource_kind, resource_id)
        )`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS sync_tombstones_expiry_idx ON sync_tombstones(tenant_id, resource_kind, expires_at)'
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_pending_ops (
          tenant_id TEXT NOT NULL,
          request_key TEXT NOT NULL,
          digest TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
          payload TEXT NOT NULL CHECK (json_valid(payload)),
          created_at INTEGER NOT NULL,
          authorization_generation TEXT,
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied','rejected','superseded')),
          result TEXT,
          settled_at INTEGER,
          PRIMARY KEY (tenant_id, request_key)
        )`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS sync_pending_open_idx ON sync_pending_ops(tenant_id, settled_at, created_at)'
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_authorizations (
          tenant_id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        )`
        }
      ]
    },
    {
      // Unattributed rows stay NULL and are refused by a principal-bound settlement.
      version: 2,
      statements: [
        { sql: 'ALTER TABLE sync_pending_ops ADD COLUMN principal_type TEXT' },
        { sql: 'ALTER TABLE sync_pending_ops ADD COLUMN principal_id TEXT' }
      ]
    },
    {
      // Instants become ISO-8601 text, which orders and compares like the epoch it replaces.
      version: 3,
      statements: [
        {
          sql: `CREATE TABLE sync_cursors_next (
          tenant_id TEXT NOT NULL,
          principal_type TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          checkpoint_id TEXT NOT NULL,
          cursor TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id)
        )`
        },
        {
          sql: `INSERT INTO sync_cursors_next
          SELECT tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id,
            cursor, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch')
          FROM sync_cursors`
        },
        { sql: 'DROP TABLE sync_cursors' },
        { sql: 'ALTER TABLE sync_cursors_next RENAME TO sync_cursors' },
        {
          sql: `CREATE TABLE sync_tombstones_next (
          tenant_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, resource_kind, resource_id)
        )`
        },
        {
          sql: `INSERT INTO sync_tombstones_next
          SELECT tenant_id, resource_kind, resource_id, version,
            strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at / 1000.0, 'unixepoch'),
            strftime('%Y-%m-%dT%H:%M:%fZ', expires_at / 1000.0, 'unixepoch')
          FROM sync_tombstones`
        },
        { sql: 'DROP TABLE sync_tombstones' },
        { sql: 'ALTER TABLE sync_tombstones_next RENAME TO sync_tombstones' },
        {
          sql: 'CREATE INDEX sync_tombstones_expiry_idx ON sync_tombstones(tenant_id, resource_kind, expires_at)'
        },
        {
          sql: `CREATE TABLE sync_pending_ops_next (
          tenant_id TEXT NOT NULL,
          request_key TEXT NOT NULL,
          digest TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
          payload TEXT NOT NULL CHECK (json_valid(payload)),
          created_at TEXT NOT NULL,
          authorization_generation TEXT,
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied','rejected','superseded')),
          result TEXT,
          settled_at TEXT,
          principal_type TEXT,
          principal_id TEXT,
          PRIMARY KEY (tenant_id, request_key)
        )`
        },
        {
          sql: `INSERT INTO sync_pending_ops_next
          SELECT tenant_id, request_key, digest, resource_kind, resource_id, operation, payload,
            strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch'),
            authorization_generation, outcome, result,
            CASE WHEN settled_at IS NULL THEN NULL
              ELSE strftime('%Y-%m-%dT%H:%M:%fZ', settled_at / 1000.0, 'unixepoch') END,
            principal_type, principal_id
          FROM sync_pending_ops`
        },
        { sql: 'DROP TABLE sync_pending_ops' },
        { sql: 'ALTER TABLE sync_pending_ops_next RENAME TO sync_pending_ops' },
        {
          sql: 'CREATE INDEX sync_pending_open_idx ON sync_pending_ops(tenant_id, settled_at, created_at)'
        },
        {
          sql: `CREATE TABLE sync_authorizations_next (
          tenant_id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        )`
        },
        {
          sql: `INSERT INTO sync_authorizations_next
          SELECT tenant_id, generation,
            strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch')
          FROM sync_authorizations`
        },
        { sql: 'DROP TABLE sync_authorizations' },
        { sql: 'ALTER TABLE sync_authorizations_next RENAME TO sync_authorizations' }
      ],
      rebuild: true
    }
  ]);
  return new SqlSyncStateStore(sqliteEngine(db));
}
