import { defineTable, sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';

export class OpsStoreUnavailable extends Error {}
export interface OpsAction {
  id: string;
  action: string;
  resourceId: string;
  actorId: string;
  note: string;
}
export interface OpsStore {
  runs(): Promise<
    { id: string; status: string; created_at: string | Date; updated_at: string | Date }[]
  >;
  auditTrail(): Promise<(OpsAction & { createdAt: string })[]>;
  recordAction(input: OpsAction): Promise<void>;
}

/** The operations store of every host; the host supplies the engine. */
export class SqlOpsStore implements OpsStore {
  constructor(private readonly engine: StorageEngine) {}
  async runs() {
    try {
      return (
        await this.engine.query(
          'SELECT id, status, created_at, updated_at FROM agent_runs ORDER BY updated_at DESC LIMIT 20'
        )
      ).rows.map((row) => ({
        id: String(row['id']),
        status: String(row['status']),
        created_at: String(row['created_at']),
        updated_at: String(row['updated_at'])
      }));
    } catch {
      throw new OpsStoreUnavailable();
    }
  }
  async auditTrail() {
    try {
      return (
        await this.engine.query(
          'SELECT id, action, resource_id, actor_id, note, created_at FROM ops_audit_trail ORDER BY created_at DESC LIMIT 50'
        )
      ).rows.map((row) => ({
        id: String(row['id']),
        action: String(row['action']),
        resourceId: String(row['resource_id']),
        actorId: String(row['actor_id']),
        note: String(row['note']),
        createdAt: new Date(String(row['created_at'])).toISOString()
      }));
    } catch {
      throw new OpsStoreUnavailable();
    }
  }
  /** Succeeds only when the engine returns the stored row. */
  async recordAction(input: OpsAction) {
    try {
      const { rows } = await this.engine.query(
        'INSERT INTO ops_audit_trail (id, action, resource_id, actor_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        [
          input.id,
          input.action,
          input.resourceId,
          input.actorId,
          input.note,
          new Date().toISOString()
        ]
      );
      if (rows.length !== 1 || rows[0]!['id'] !== input.id) throw new OpsStoreUnavailable();
    } catch {
      throw new OpsStoreUnavailable();
    }
  }
}

export const opsAuditTrailTable = defineTable({
  name: 'ops_audit_trail',
  columns: {
    id: { type: 'text', primaryKey: true },
    action: { type: 'text' },
    resource_id: { type: 'text' },
    actor_id: { type: 'text' },
    note: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

/** A SQLite host creates the audit trail when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteOpsStore(database: SqliteDatabase): Promise<SqlOpsStore> {
  await database.migrate('operations-audit', 1, [
    {
      sql: 'CREATE TABLE ops_audit_trail(id TEXT PRIMARY KEY,action TEXT NOT NULL,resource_id TEXT NOT NULL,actor_id TEXT NOT NULL,note TEXT NOT NULL,created_at TEXT NOT NULL)'
    }
  ]);
  return new SqlOpsStore(sqliteEngine(database));
}
