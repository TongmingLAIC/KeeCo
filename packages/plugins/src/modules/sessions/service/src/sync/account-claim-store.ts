import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type DomainMigrationDatabase,
  type StorageEngine
} from '@keeco/storage/driver';
import { CLAIM_IN_FLIGHT_SCAN_LIMIT, claimIsUnfinished } from './account-claim.js';
import type {
  AccountClaimPlan,
  AccountClaimPlanStore,
  AccountClaimReceipt
} from './account-claim.js';

export const accountClaimPlansTable = defineTable({
  name: 'account_claim_plans',
  columns: {
    plan_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    digest: { type: 'text' },
    record: { type: 'json' },
    created_at: { type: 'timestamp' },
    from_account_id: { type: 'text', nullable: true },
    to_account_id: { type: 'text', nullable: true }
  }
});

export const accountClaimReceiptsTable = defineTable({
  name: 'account_claim_receipts',
  columns: {
    plan_id: { type: 'text' },
    step_id: { type: 'text' },
    status: { type: 'text' },
    record: { type: 'json' },
    recorded_at: { type: 'timestamp' }
  },
  unique: [['plan_id', 'step_id']]
});

const instant = (value: string): string => new Date(value).toISOString();

/**
 * Durable account-claim plans and receipts. The plan is written before any
 * step runs, and a receipt is insert-once except that a FAILED step may be
 * retried, so a crash forward-completes instead of repeating a side effect.
 */
export class AccountClaimStore implements AccountClaimPlanStore {
  constructor(private readonly engine: StorageEngine) {}

  async create(plan: AccountClaimPlan): Promise<'created' | 'exists'> {
    const result = await this.engine.query(
      `INSERT INTO account_claim_plans
        (plan_id,tenant_id,digest,record,created_at,from_account_id,to_account_id)
        VALUES (?,?,?,?,?,?,?)
        ON CONFLICT (plan_id) DO NOTHING`,
      [
        plan.planId,
        plan.tenantId,
        plan.digest,
        JSON.stringify(plan),
        instant(plan.createdAt),
        plan.from.accountId,
        plan.to.accountId
      ]
    );
    return result.changes > 0 ? 'created' : 'exists';
  }

  async read(planId: string): Promise<AccountClaimPlan | null> {
    const row = (
      await this.engine.query('SELECT record FROM account_claim_plans WHERE plan_id=?', [planId])
    ).rows[0];
    return row ? (JSON.parse(String(row['record'])) as AccountClaimPlan) : null;
  }

  async recordReceipt(receipt: AccountClaimReceipt): Promise<'recorded' | 'exists'> {
    const result = await this.engine.query(
      `INSERT INTO account_claim_receipts (plan_id,step_id,status,record,recorded_at)
        VALUES (?,?,?,?,?)
        ON CONFLICT (plan_id,step_id) DO UPDATE SET
          status=excluded.status, record=excluded.record, recorded_at=excluded.recorded_at
        WHERE account_claim_receipts.status='failed'`,
      [
        receipt.planId,
        receipt.stepId,
        receipt.status,
        JSON.stringify(receipt),
        instant(receipt.recordedAt)
      ]
    );
    return result.changes > 0 ? 'recorded' : 'exists';
  }

  async listReceipts(planId: string): Promise<AccountClaimReceipt[]> {
    const { rows } = await this.engine.query(
      'SELECT record FROM account_claim_receipts WHERE plan_id=? ORDER BY recorded_at, step_id',
      [planId]
    );
    return rows.map((row) => JSON.parse(String(row['record'])) as AccountClaimReceipt);
  }

  /**
   * Read-only, bounded newest-first. A full page with nothing unfinished
   * answers `true`: the identity-claim view must not say "idle" when older
   * plans were not examined.
   */
  async claimInFlight(tenantId: string, accountId: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT record FROM account_claim_plans
        WHERE tenant_id=? AND (from_account_id=? OR to_account_id=?)
        ORDER BY created_at DESC LIMIT ?`,
      [tenantId, accountId, accountId, CLAIM_IN_FLIGHT_SCAN_LIMIT]
    );
    for (const row of rows) {
      const plan = JSON.parse(String(row['record'])) as AccountClaimPlan;
      if (claimIsUnfinished(plan, await this.listReceipts(plan.planId))) return true;
    }
    return rows.length >= CLAIM_IN_FLIGHT_SCAN_LIMIT;
  }
}

type AccountClaimSqliteDatabase = DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0];

/** A SQLite host creates its claim schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAccountClaimStore(
  db: AccountClaimSqliteDatabase
): Promise<AccountClaimStore> {
  await applyDomainMigrations(db, 'account-claim', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE IF NOT EXISTS account_claim_plans (
          plan_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          record TEXT NOT NULL CHECK (json_valid(record)),
          created_at INTEGER NOT NULL
        )`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS account_claim_receipts (
          plan_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('applied','skipped','failed')),
          record TEXT NOT NULL CHECK (json_valid(record)),
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (plan_id, step_id)
        )`
        }
      ]
    },
    {
      // Instants become ISO-8601 text and the plan's accounts become columns.
      version: 2,
      statements: [
        {
          sql: `CREATE TABLE account_claim_plans_next (
          plan_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          record TEXT NOT NULL CHECK (json_valid(record)),
          created_at TEXT NOT NULL,
          from_account_id TEXT,
          to_account_id TEXT
        )`
        },
        {
          sql: `INSERT INTO account_claim_plans_next
          SELECT plan_id, tenant_id, digest, record,
            strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch'),
            json_extract(record, '$.from.accountId'), json_extract(record, '$.to.accountId')
          FROM account_claim_plans`
        },
        { sql: 'DROP TABLE account_claim_plans' },
        { sql: 'ALTER TABLE account_claim_plans_next RENAME TO account_claim_plans' },
        {
          sql: `CREATE TABLE account_claim_receipts_next (
          plan_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('applied','skipped','failed')),
          record TEXT NOT NULL CHECK (json_valid(record)),
          recorded_at TEXT NOT NULL,
          PRIMARY KEY (plan_id, step_id)
        )`
        },
        {
          sql: `INSERT INTO account_claim_receipts_next
          SELECT plan_id, step_id, status, record,
            strftime('%Y-%m-%dT%H:%M:%fZ', recorded_at / 1000.0, 'unixepoch')
          FROM account_claim_receipts`
        },
        { sql: 'DROP TABLE account_claim_receipts' },
        { sql: 'ALTER TABLE account_claim_receipts_next RENAME TO account_claim_receipts' }
      ],
      rebuild: true
    }
  ]);
  return new AccountClaimStore(sqliteEngine(db));
}
