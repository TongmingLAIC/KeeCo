import { defineTable, sqliteEngine } from '@keeco/storage/driver';
import type { DomainMigrationDatabase, EngineValue, StorageEngine } from '@keeco/storage/driver';
import { canonicalAmountCents, readCanonicalInteger } from './delegation-canonical-integers.js';
import type {
  DelegationUsageAdjustment,
  DelegationUsageRecord,
  DelegationUsageStore,
  RecordUsageOutcome
} from './delegation-usage.js';

export const delegationUsageRecordsTable = defineTable({
  name: 'delegation_usage_records',
  columns: {
    tenant_id: { type: 'text' },
    usage_key: { type: 'text' },
    order_key: { type: 'text', nullable: true },
    budget_reference: { type: 'text' },
    kind: { type: 'text' },
    amount_cents: { type: 'integer' },
    basis: { type: 'text', nullable: true },
    recorded_at: { type: 'integer' }
  },
  unique: [['tenant_id', 'usage_key']],
  indexes: [
    { name: 'delegation_usage_records_reference', columns: ['tenant_id', 'budget_reference'] }
  ]
});

export const delegationUnpricedCallsTable = defineTable({
  name: 'delegation_unpriced_calls',
  columns: {
    tenant_id: { type: 'text' },
    usage_key: { type: 'text' },
    budget_reference: { type: 'text' }
  },
  unique: [['tenant_id', 'budget_reference', 'usage_key']]
});

export const DELEGATION_USAGE_SCHEMA_VERSION = 3;

export const DELEGATION_USAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delegation_usage_records (
  tenant_id TEXT NOT NULL,
  usage_key TEXT NOT NULL,
  order_key TEXT,
  budget_reference TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('conservative', 'actual')),
  amount_cents INTEGER NOT NULL,
  basis TEXT,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, usage_key)
);
CREATE INDEX IF NOT EXISTS delegation_usage_records_reference
  ON delegation_usage_records (tenant_id, budget_reference);
`;

type Row = Record<string, EngineValue>;
const num = (value: EngineValue | undefined): number => readCanonicalInteger(value, 'usage row');
const text = (value: EngineValue | undefined): string => String(value ?? '');

function toRecord(row: Row): DelegationUsageRecord {
  return {
    usageKey: text(row['usage_key']),
    orderKey: row['order_key'] == null ? null : text(row['order_key']),
    budgetReference: text(row['budget_reference']),
    kind: text(row['kind']) as DelegationUsageRecord['kind'],
    amountCents: num(row['amount_cents']),
    basis: row['basis'] == null ? null : text(row['basis']),
    recordedAt: num(row['recorded_at'])
  };
}

/**
 * The initiator-side usage ledger of remote delegations. A usage key records
 * once: the same association replays and a divergent one conflicts.
 * Conservative and actual records coexist, and the adjustment is derived
 * from them, never written over them.
 */
export class SqlDelegationUsageStore implements DelegationUsageStore {
  constructor(private readonly engine: StorageEngine) {}

  async initialize(): Promise<void> {
    const missing: string[] = [];
    for (const table of ['delegation_usage_records', 'delegation_unpriced_calls'])
      if ((await this.engine.describe(table)).length === 0) missing.push(table);
    if (missing.length > 0)
      throw new Error(
        `delegation usage tables missing (${missing.join(', ')}) — the 'delegations' migration has not run`
      );
  }

  async markUnpriced(tenantId: string, reference: string, usageKey: string): Promise<void> {
    await this.engine.query(
      'INSERT INTO delegation_unpriced_calls(tenant_id,budget_reference,usage_key) VALUES(?,?,?) ON CONFLICT DO NOTHING',
      [tenantId, reference, usageKey]
    );
  }

  /** A later receipt resolves the same attempt only under the original association. */
  async hasUnpricedCalls(tenantId: string, reference: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT 1 AS unpriced FROM delegation_unpriced_calls u WHERE u.tenant_id=? AND u.budget_reference=?
       AND NOT EXISTS (SELECT 1 FROM delegation_usage_records r WHERE r.tenant_id=u.tenant_id
         AND r.budget_reference=u.budget_reference AND r.usage_key=u.usage_key AND r.kind='actual') LIMIT 1`,
      [tenantId, reference]
    );
    return rows.length > 0;
  }

  async record(
    tenantId: string,
    input: {
      usageKey: string;
      orderKey: string | null;
      budgetReference: string;
      kind: 'conservative' | 'actual';
      amountCents: number;
      basis: string | null;
    },
    now: Date
  ): Promise<RecordUsageOutcome> {
    // Replay equality and the stored amount are exact only for safe integers.
    canonicalAmountCents(input.amountCents, 'input.amountCents');
    // The read-then-insert replay check is race-free only under the tenant lock.
    return this.engine.transact(async (tx) => {
      await tx.lock(`delegation-usage:${tenantId}`);
      const row = (
        await tx.query('SELECT * FROM delegation_usage_records WHERE tenant_id=? AND usage_key=?', [
          tenantId,
          input.usageKey
        ])
      ).rows[0];
      if (row) {
        // Basis is not part of the association.
        const same =
          text(row['order_key']) === (input.orderKey ?? '') &&
          text(row['budget_reference']) === input.budgetReference &&
          text(row['kind']) === input.kind &&
          num(row['amount_cents']) === input.amountCents;
        return same ? { outcome: 'replay' } : { outcome: 'conflict' };
      }
      await tx.query(
        `INSERT INTO delegation_usage_records
           (tenant_id, usage_key, order_key, budget_reference, kind, amount_cents, basis, recorded_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [
          tenantId,
          input.usageKey,
          input.orderKey,
          input.budgetReference,
          input.kind,
          input.amountCents,
          input.basis,
          now.getTime()
        ]
      );
      return { outcome: 'recorded' };
    });
  }

  async listByReference(
    tenantId: string,
    budgetReference: string
  ): Promise<readonly DelegationUsageRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM delegation_usage_records
       WHERE tenant_id=? AND budget_reference=?
       ORDER BY recorded_at ASC, usage_key ASC`,
      [tenantId, budgetReference]
    );
    return rows.map(toRecord);
  }

  async adjustmentFor(
    tenantId: string,
    budgetReference: string
  ): Promise<DelegationUsageAdjustment> {
    const { rows } = await this.engine.query(
      `SELECT kind, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
       FROM delegation_usage_records
       WHERE tenant_id=? AND budget_reference=?
       GROUP BY kind`,
      [tenantId, budgetReference]
    );
    let settledCents = 0;
    let actualCents = 0;
    let conservativeCount = 0;
    let actualCount = 0;
    for (const row of rows) {
      if (text(row['kind']) === 'conservative') {
        conservativeCount = num(row['n']);
        settledCents = num(row['total']);
      } else {
        actualCount = num(row['n']);
        actualCents = num(row['total']);
      }
    }
    return {
      budgetReference,
      settledCents,
      actualCents,
      deltaCents: actualCents - settledCents,
      conservativeCount,
      actualCount
    };
  }
}

/**
 * Applies the usage steps (v3, v4) of the SQLite 'delegations' domain, after
 * the inbox (v1) and outbox (v2). The driver refuses a step behind the
 * recorded version, so each step is gated.
 */
export async function openSqliteDelegationUsageStore(
  db: DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<SqlDelegationUsageStore> {
  const recorded = await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
    'delegations'
  ]);
  const version = Number(recorded.rows[0]?.['version'] ?? 0);
  if (version <= DELEGATION_USAGE_SCHEMA_VERSION)
    await db.migrate('delegations', DELEGATION_USAGE_SCHEMA_VERSION, [
      { sql: DELEGATION_USAGE_SCHEMA_SQL, script: true }
    ]);
  if (version <= 4)
    await db.migrate('delegations', 4, [
      {
        sql: `CREATE TABLE delegation_unpriced_calls (
        tenant_id TEXT NOT NULL, usage_key TEXT NOT NULL, budget_reference TEXT NOT NULL,
        PRIMARY KEY (tenant_id, budget_reference, usage_key)
      )`,
        script: true
      }
    ]);
  return new SqlDelegationUsageStore(sqliteEngine(db));
}
