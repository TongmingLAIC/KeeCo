import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { EgressAuditEntry } from './egress.js';

export interface EgressAuditStore {
  append(entry: EgressAuditEntry): Promise<void>;
}
const schema = `CREATE TABLE IF NOT EXISTS connection_egress_audit (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, connection_id TEXT,
  request_id TEXT NOT NULL, exchange_id TEXT NOT NULL, provider_id TEXT NOT NULL,
  operation_id TEXT NOT NULL, outcome TEXT NOT NULL, occurred_at TEXT NOT NULL, payload TEXT NOT NULL)`;
function values(entry: EgressAuditEntry) {
  const payload = {
    activity: entry.activity,
    activityId: entry.activityId,
    runId: entry.runId,
    callId: entry.callId,
    attemptId: entry.attemptId,
    generation: entry.generation,
    authorizationDecisionId: entry.authorizationDecisionId,
    operationVersion: entry.operationVersion,
    method: entry.method,
    origin: new URL(entry.url).origin,
    status: entry.status,
    reason: entry.reason ?? null
  };
  return [
    entry.eventId,
    entry.tenantId,
    entry.connectionId,
    entry.requestId,
    entry.exchangeId,
    entry.providerId,
    entry.operation,
    entry.outcome,
    entry.at,
    JSON.stringify(payload)
  ];
}
const columns =
  '(id,tenant_id,connection_id,request_id,exchange_id,provider_id,operation_id,outcome,occurred_at,payload)';
/** The egress audit store of every host; the host supplies the engine. */
export class SqlEgressAuditStore implements EgressAuditStore {
  constructor(private readonly engine: StorageEngine) {}
  async append(entry: EgressAuditEntry): Promise<void> {
    await this.engine.query(
      `INSERT INTO connection_egress_audit ${columns} VALUES (?,?,?,?,?,?,?,?,?,?)`,
      values(entry)
    );
  }
}

export const connectionEgressAuditTable = defineTable({
  name: 'connection_egress_audit',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    connection_id: { type: 'text', nullable: true },
    request_id: { type: 'text' },
    exchange_id: { type: 'text' },
    provider_id: { type: 'text' },
    operation_id: { type: 'text' },
    outcome: { type: 'text' },
    occurred_at: { type: 'timestamp' },
    payload: { type: 'json' }
  }
});

/** A SQLite host creates the audit table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteEgressAuditStore(
  db: SqliteDriverPort
): Promise<SqlEgressAuditStore> {
  await applyDomainMigrations(db, 'connection-egress-audit', [
    {
      version: 1,
      statements: [
        { sql: schema },
        {
          sql: 'CREATE INDEX IF NOT EXISTS connection_egress_audit_exchange ON connection_egress_audit(tenant_id,exchange_id,occurred_at)'
        }
      ]
    }
  ]);
  return new SqlEgressAuditStore(sqliteEngine(db));
}
