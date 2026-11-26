import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  validateReservation,
  maintenanceLimit,
  budgetUsage,
  type BudgetUsage,
  type BudgetReservation,
  type BudgetReservationStore,
  type BudgetReservationMaintenance,
  type PendingBudgetReservation
} from './reservations.js';

/** Personal-device provider budgets share the same reservation semantics. */
export class SqliteBudgetReservations
  implements BudgetReservationStore, BudgetReservationMaintenance
{
  constructor(private readonly database: SqliteDatabase) {}
  async usage(tenantId: string, bucket: string): Promise<BudgetUsage> {
    const result = await this.database.query(
      `SELECT COALESCE(sum(CASE WHEN settled=1 THEN COALESCE(actual,amount) ELSE 0 END),0) AS charged,
        COALESCE(sum(CASE WHEN settled=0 THEN amount ELSE 0 END),0) AS reserved
       FROM resource_budget_reservations WHERE tenant_id=? AND bucket=?
         AND (settled=0 OR expires_at IS NULL OR expires_at>unixepoch('subsec')*1000)`,
      [tenantId, bucket]
    );
    return budgetUsage(Number(result.rows[0]?.['charged']), Number(result.rows[0]?.['reserved']));
  }
  async initialize(): Promise<void> {
    // Keep the version read and all three migrations together across adapter instances.
    // migrate() locks each version separately, so a stale read could otherwise
    // try to apply an earlier version after another initializer upgrades the schema.
    await this.database.coordinate('resource-budgets:initialize', () => this.initializeSchema());
  }
  private async initializeSchema(): Promise<void> {
    await applyDomainMigrations(this.database, 'resource-budgets', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE IF NOT EXISTS resource_budget_reservations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
        amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
        window_ms INTEGER NOT NULL CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL)`
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_expiry ON resource_budget_reservations(expires_at) WHERE settled=1'
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at)'
          }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: `CREATE TABLE resource_budget_reservations_lifetime (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket TEXT NOT NULL, request_id TEXT,
        amount INTEGER NOT NULL CHECK(amount>0), actual INTEGER CHECK(actual>=0),
        window_ms INTEGER CHECK(window_ms>0), settled INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER)`
          },
          {
            sql: `INSERT INTO resource_budget_reservations_lifetime SELECT * FROM resource_budget_reservations`
          },
          { sql: `DROP TABLE resource_budget_reservations` },
          {
            sql: `ALTER TABLE resource_budget_reservations_lifetime RENAME TO resource_budget_reservations`
          },
          {
            sql: `CREATE INDEX resource_budget_reservations_expiry ON resource_budget_reservations(expires_at) WHERE settled=1`
          },
          {
            sql: `CREATE INDEX resource_budget_reservations_active ON resource_budget_reservations(tenant_id,bucket,expires_at)`
          }
        ]
      },
      {
        version: 3,
        statements: [
          {
            sql: 'CREATE INDEX IF NOT EXISTS resource_budget_reservations_unsettled_idx ON resource_budget_reservations(expires_at, id) WHERE settled=0'
          }
        ]
      }
    ]);
  }
  async reserve(input: BudgetReservation): Promise<boolean> {
    validateReservation(input);
    await this.collectExpired(100);
    const result = await this.database.query(
      `INSERT INTO resource_budget_reservations
      (id,tenant_id,bucket,amount,window_ms,expires_at,request_id)
      SELECT ?,?,?,?,?,unixepoch('subsec')*1000+?+900000,?
      WHERE ? + COALESCE((SELECT sum(COALESCE(actual,amount)) FROM resource_budget_reservations
        WHERE tenant_id=? AND bucket=? AND (settled=0 OR expires_at IS NULL OR expires_at>unixepoch('subsec')*1000)),0) <= ? ON CONFLICT(id) DO NOTHING RETURNING id`,
      [
        input.id,
        input.tenantId,
        input.bucket,
        input.amount,
        input.windowMs,
        input.windowMs,
        input.requestId ?? null,
        input.amount,
        input.tenantId,
        input.bucket,
        input.limit
      ]
    );
    if (result.rows.length === 1) return true;
    const row = (
      await this.database.query(
        'SELECT tenant_id,bucket,amount,window_ms,request_id FROM resource_budget_reservations WHERE id=?',
        [input.id]
      )
    ).rows[0];
    if (!row) return false;
    if (
      row['tenant_id'] !== input.tenantId ||
      row['bucket'] !== input.bucket ||
      Number(row['amount']) !== input.amount ||
      (row['window_ms'] === null ? null : Number(row['window_ms'])) !== input.windowMs ||
      row['request_id'] !== (input.requestId ?? null)
    )
      throw new Error('budget_reservation_conflict');
    return true;
  }
  async settle(id: string, actual: number | null): Promise<void> {
    if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0))
      throw new Error('invalid_budget_settlement');
    if (actual === null) {
      const row = await this.database.query(
        'SELECT id FROM resource_budget_reservations WHERE id=? AND settled=0',
        [id]
      );
      if (row.rows.length !== 1) throw new Error('budget_settlement_missing_or_conflicting');
      return;
    }
    const result = await this.database.query(
      `UPDATE resource_budget_reservations SET actual=?,settled=1,
      expires_at=CASE WHEN settled=1 THEN expires_at ELSE unixepoch('subsec')*1000+window_ms END
      WHERE id=? AND (settled=0 OR actual IS ?)`,
      [actual, id, actual]
    );
    if (result.changes !== 1) throw new Error('budget_settlement_missing_or_conflicting');
  }
  async pending(limit = 100): Promise<PendingBudgetReservation[]> {
    const result = await this.database.query(
      `SELECT id,tenant_id AS tenantId,bucket,amount,request_id AS requestId
      FROM resource_budget_reservations WHERE settled=0 ORDER BY expires_at,id LIMIT ?`,
      [maintenanceLimit(limit)]
    );
    return result.rows.map((row) => ({
      id: String(row['id']),
      tenantId: String(row['tenantId']),
      bucket: String(row['bucket']),
      amount: Number(row['amount']),
      requestId: row['requestId'] === null ? null : String(row['requestId'])
    }));
  }
  async findPending(id: string): Promise<PendingBudgetReservation | null> {
    const result = await this.database.query(
      `SELECT id,tenant_id AS tenantId,bucket,amount,request_id AS requestId
      FROM resource_budget_reservations WHERE id=? AND settled=0`,
      [id]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row['id']),
      tenantId: String(row['tenantId']),
      bucket: String(row['bucket']),
      amount: Number(row['amount']),
      requestId: row['requestId'] === null ? null : String(row['requestId'])
    };
  }
  async confirmEnded(id: string) {
    const result = await this.database.query(
      `UPDATE resource_budget_reservations SET actual=amount,settled=1,
      expires_at=CASE WHEN settled=1 THEN expires_at ELSE unixepoch('subsec')*1000+window_ms END
      WHERE id=? AND (settled=0 OR actual=amount)`,
      [id]
    );
    if (result.changes !== 1) throw new Error('budget_settlement_missing_or_conflicting');
  }
  async collectExpired(limit = 100) {
    const result = await this.database.query(
      `DELETE FROM resource_budget_reservations WHERE id IN
      (SELECT id FROM resource_budget_reservations WHERE settled=1 AND expires_at<=unixepoch('subsec')*1000 ORDER BY expires_at,id LIMIT ?)`,
      [maintenanceLimit(limit)]
    );
    return result.changes;
  }
}
