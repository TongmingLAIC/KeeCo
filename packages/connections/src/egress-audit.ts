import type { Pool } from 'pg';
import { applyDomainMigrations, type SqliteDriverPort } from '@keeco/storage/driver';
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
export class SqliteEgressAuditStore implements EgressAuditStore {
  private constructor(private readonly db: SqliteDriverPort) {}
  static async open(db: SqliteDriverPort): Promise<SqliteEgressAuditStore> {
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
    return new SqliteEgressAuditStore(db);
  }
  async append(entry: EgressAuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO connection_egress_audit ${columns} VALUES (?,?,?,?,?,?,?,?,?,?)`,
      values(entry)
    );
  }
}
export class PgEgressAuditStore implements EgressAuditStore {
  constructor(private readonly pool: Pool) {}
  async append(entry: EgressAuditEntry): Promise<void> {
    await this.pool.query(
      `INSERT INTO connection_egress_audit ${columns} VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      values(entry)
    );
  }
}
