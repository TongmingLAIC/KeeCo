import {
  applyDomainMigrations,
  sqliteEngine,
  SqliteOwnerError,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import { MonthlyBudgetEngine, SqlBudgetStorage } from '@keeco/usage';
import { migrateSqliteUsageLedger } from './usage-store-sqlite.js';

/** SQLite's form of a declared decimal(38,12) column: canonical text and nothing else. */
const money = (name: string, nullable = false) => {
  const whole = `substr(${name}, 1, length(${name}) - 13)`;
  const digits = `replace(${whole}, '-', '')`;
  return `${name} TEXT CHECK (typeof(${name}) IN ('text', 'null') AND ${name} GLOB '*.${'[0-9]'.repeat(12)}' AND length(${digits}) BETWEEN 1 AND 26 AND ${digits} NOT GLOB '*[^0-9]*' AND ${digits} NOT GLOB '0?*' AND ${whole} IN (${digits}, '-' || ${digits}) AND ${name} <> '-0.000000000000')${nullable ? '' : ' NOT NULL'}`;
};
const field = (path: string) => `json_extract(record,'$.${path}')`;
const text = (path: string, fallback = "''") => `COALESCE(${field(path)},${fallback})`;
const integer = (path: string) => `CAST(COALESCE(${field(path)},0) AS INTEGER)`;
const flag = (path: string) => `CASE WHEN COALESCE(${field(path)},0) THEN 1 ELSE 0 END`;
const stamp = (path: string) =>
  `COALESCE(${field(path)},${field('created_at')},'1970-01-01T00:00:00.000Z')`;
/** A JSON amount as canonical 12-place text; the JSON ledger wrote `0` for zero. */
const amount = (path: string) => {
  const value = `CAST(COALESCE(${field(path)},'0') AS TEXT)`;
  return `CASE WHEN instr(${value},'.')=0 THEN ${value}||'.000000000000' ELSE substr(${value}||'000000000000',1,instr(${value},'.')+12) END`;
};
const optionalAmount = (path: string) =>
  `CASE WHEN ${field(path)} IS NULL THEN NULL ELSE ${amount(path)} END`;
const copy = (table: string, entity: string, columns: Record<string, string>) => ({
  sql: `INSERT INTO ${table}(${Object.keys(columns).join(',')}) SELECT ${Object.values(columns).join(',')} FROM monthly_budget_records WHERE entity='${entity}'`
});

/** The relational ledger the Web host's migrations also create, filled from the JSON records. */
const relationalLedger = [
  {
    sql: `CREATE TABLE tenant_quotas (tenant_id TEXT PRIMARY KEY, max_users INTEGER NOT NULL, max_instances INTEGER NOT NULL, max_running_instances INTEGER NOT NULL, billing_cycle_day INTEGER NOT NULL, monthly_token_limit INTEGER NOT NULL, monthly_cost_limit_cents INTEGER NOT NULL, member_monthly_token_limit INTEGER NOT NULL, member_monthly_cost_limit_cents INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ${money('monthly_cost_limit')}, ${money('member_monthly_cost_limit')})`
  },
  {
    sql: `CREATE TABLE teams (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_team_id TEXT, status TEXT NOT NULL, deleted INTEGER NOT NULL, monthly_token_limit INTEGER NOT NULL, ${money('monthly_cost_limit')}, member_monthly_token_limit INTEGER NOT NULL, ${money('member_monthly_cost_limit')}, retired_name_owner TEXT)`
  },
  { sql: 'CREATE INDEX teams_tenant ON teams(tenant_id)' },
  {
    sql: 'CREATE TABLE team_members (team_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL, is_primary INTEGER NOT NULL, UNIQUE (team_id, user_id))'
  },
  { sql: 'CREATE INDEX team_members_user ON team_members(user_id)' },
  {
    sql: `CREATE TABLE monthly_quota_policies (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, token_limit INTEGER NOT NULL, ${money('cost_limit')}, warning_levels TEXT NOT NULL, overage_policy TEXT NOT NULL, temporary_allowance_tokens INTEGER NOT NULL, ${money('temporary_allowance_cost')}, status TEXT NOT NULL, updated_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, subject_type, subject_id))`
  },
  {
    sql: `CREATE TABLE monthly_quotas (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, month TEXT NOT NULL, token_limit INTEGER NOT NULL, ${money('cost_limit')}, used_tokens INTEGER NOT NULL, ${money('used_cost')}, reserved_tokens INTEGER NOT NULL, ${money('reserved_cost')}, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, subject_type, subject_id, month))`
  },
  {
    sql: `CREATE TABLE monthly_quota_reservations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL, currency TEXT NOT NULL, ${money('exchange_rate')}, estimated_tokens INTEGER NOT NULL, ${money('estimated_cost')}, actual_tokens INTEGER, ${money('actual_cost', true)}, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, pricing_snapshot TEXT, model_catalog_id TEXT, dispatch_state TEXT NOT NULL, reconciliation_context TEXT, upstream_request_id TEXT, recovery_receipt TEXT, reconciliation_state TEXT NOT NULL, reconciliation_attempts INTEGER NOT NULL, reconciliation_next_at TEXT NOT NULL, reconciliation_lease TEXT, reconciliation_lease_until TEXT, reconciliation_error TEXT, reconciled_at TEXT, account_id TEXT, funding_kind TEXT, funding_owner_id TEXT, UNIQUE (tenant_id, request_id))`
  },
  {
    sql: 'CREATE INDEX monthly_quota_reservations_due ON monthly_quota_reservations(reconciliation_next_at, id)'
  },
  {
    sql: 'CREATE TABLE monthly_quota_reservation_subjects (reservation_id TEXT NOT NULL, quota_id TEXT NOT NULL, UNIQUE (reservation_id, quota_id))'
  },
  {
    sql: `CREATE TABLE billing_currency_rates (base_currency TEXT NOT NULL, quote_currency TEXT NOT NULL, rate_date TEXT CHECK (typeof(rate_date) IN ('text', 'null') AND rate_date >= '0001-01-01' AND date(rate_date) IS rate_date) NOT NULL, ${money('rate')}, source TEXT NOT NULL, UNIQUE (base_currency, quote_currency, rate_date))`
  },
  copy('tenant_quotas', 'tenant', {
    tenant_id: 'key',
    max_users: integer('max_users'),
    max_instances: integer('max_instances'),
    max_running_instances: integer('max_running_instances'),
    billing_cycle_day: `CAST(COALESCE(${field('billing_cycle_day')},1) AS INTEGER)`,
    monthly_token_limit: integer('monthly_token_limit'),
    monthly_cost_limit_cents: integer('monthly_cost_limit_cents'),
    member_monthly_token_limit: integer('member_monthly_token_limit'),
    member_monthly_cost_limit_cents: integer('member_monthly_cost_limit_cents'),
    created_at: stamp('created_at'),
    updated_at: stamp('updated_at'),
    monthly_cost_limit: amount('monthly_cost_limit'),
    member_monthly_cost_limit: amount('member_monthly_cost_limit')
  }),
  copy('teams', 'team', {
    id: 'key',
    tenant_id: text('tenant_id'),
    name: text('name'),
    description: text('description'),
    created_by: text('created_by'),
    created_at: stamp('created_at'),
    updated_at: stamp('updated_at'),
    parent_team_id: field('parent_team_id'),
    status: text('status', "'active'"),
    deleted: flag('deleted'),
    monthly_token_limit: integer('monthly_token_limit'),
    monthly_cost_limit: amount('monthly_cost_limit'),
    member_monthly_token_limit: integer('member_monthly_token_limit'),
    member_monthly_cost_limit: amount('member_monthly_cost_limit')
  }),
  copy('team_members', 'member', {
    team_id: text('team_id'),
    user_id: text('user_id'),
    role: text('role', "'member'"),
    added_by: text('added_by'),
    added_at: stamp('created_at'),
    is_primary: flag('is_primary')
  }),
  copy('monthly_quota_policies', 'policy', {
    id: text('id'),
    tenant_id: text('tenant_id'),
    subject_type: text('subject_type'),
    subject_id: text('subject_id'),
    token_limit: integer('token_limit'),
    cost_limit: amount('cost_limit'),
    warning_levels: text('warning_thresholds', "'[80,90,100]'"),
    overage_policy: text('overage_policy', "'block'"),
    temporary_allowance_tokens: integer('temporary_allowance_tokens'),
    temporary_allowance_cost: amount('temporary_allowance_cost'),
    status: text('status', "'active'"),
    updated_by: field('updated_by'),
    created_at: stamp('created_at'),
    updated_at: stamp('updated_at')
  }),
  copy('monthly_quotas', 'period', {
    id: text('id'),
    tenant_id: text('tenant_id'),
    subject_type: text('subject_type'),
    subject_id: text('subject_id'),
    month: text('month'),
    token_limit: integer('token_limit'),
    cost_limit: amount('cost_limit'),
    used_tokens: integer('used_tokens'),
    used_cost: amount('used_cost'),
    reserved_tokens: integer('reserved_tokens'),
    reserved_cost: amount('reserved_cost'),
    created_at: stamp('created_at'),
    updated_at: stamp('updated_at')
  }),
  copy('monthly_quota_reservations', 'reservation', {
    id: text('id'),
    tenant_id: text('tenant_id'),
    user_id: text('user_id'),
    request_id: text('request_id'),
    state: text('state'),
    currency: text('currency'),
    exchange_rate: amount('exchange_rate'),
    estimated_tokens: integer('estimated_tokens'),
    estimated_cost: amount('estimated_cost'),
    actual_tokens: `CAST(${field('actual_tokens')} AS INTEGER)`,
    actual_cost: optionalAmount('actual_cost'),
    created_at: stamp('created_at'),
    updated_at: stamp('updated_at'),
    pricing_snapshot: field('pricing_snapshot'),
    model_catalog_id: field('model_catalog_id'),
    dispatch_state: text('dispatch_state', "'untracked'"),
    reconciliation_context: field('reconciliation_context'),
    upstream_request_id: field('upstream_request_id'),
    recovery_receipt: field('recovery_receipt'),
    reconciliation_state: text('reconciliation_state', "'pending'"),
    reconciliation_attempts: integer('reconciliation_attempts'),
    reconciliation_next_at: stamp('reconciliation_next_at'),
    reconciliation_lease: field('reconciliation_lease'),
    reconciliation_lease_until: field('reconciliation_lease_until'),
    reconciliation_error: field('reconciliation_error'),
    reconciled_at: field('reconciled_at'),
    account_id: field('account_id'),
    funding_kind: field('funding_kind'),
    funding_owner_id: field('funding_owner_id')
  }),
  {
    sql: `INSERT OR IGNORE INTO monthly_quota_reservation_subjects(reservation_id,quota_id)
      SELECT ${field('id')},q.value FROM monthly_budget_records,json_each(record,'$.quota_ids') q WHERE entity='reservation'`
  },
  copy('billing_currency_rates', 'rate', {
    base_currency: text('base_currency'),
    quote_currency: text('quote_currency'),
    rate_date: text('rate_date'),
    rate: amount('rate'),
    source: text('source')
  }),
  { sql: 'DROP TABLE monthly_budget_records' },
  { sql: 'DROP TABLE monthly_budget_revision' }
];

export interface SqliteMonthlyBudget {
  readonly storage: SqlBudgetStorage;
  readonly service: MonthlyBudgetEngine<StorageTransaction>;
}

async function migrateBudgetThroughV5(database: SqliteDatabase): Promise<void> {
  await applyDomainMigrations(database, 'monthly-budget', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE monthly_budget_records(entity TEXT NOT NULL,key TEXT NOT NULL,tenant_id TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),PRIMARY KEY(entity,key))`
        },
        {
          sql: 'CREATE INDEX monthly_budget_records_tenant ON monthly_budget_records(tenant_id,entity,key)'
        },
        {
          sql: 'CREATE TABLE monthly_budget_revision(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL)'
        },
        { sql: 'INSERT INTO monthly_budget_revision VALUES(1,0)' },
        {
          sql: 'CREATE TABLE billing_account_subjects(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,account_id TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id))'
        },
        {
          sql: 'INSERT INTO billing_account_subjects SELECT tenant_id,user_id,account_id FROM identity_account_memberships'
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: `CREATE TRIGGER billing_account_subject_link AFTER INSERT ON identity_account_memberships BEGIN
        INSERT OR IGNORE INTO billing_account_subjects(tenant_id,user_id,account_id)
        SELECT NEW.tenant_id,NEW.user_id,NEW.account_id FROM identity_users u JOIN identity_tenants t ON t.id=u.tenant_id
        WHERE u.id=NEW.user_id AND u.tenant_id=NEW.tenant_id;
      END`
        },
        {
          sql: `CREATE TRIGGER billing_account_user_link AFTER INSERT ON identity_users BEGIN
        INSERT OR IGNORE INTO billing_account_subjects(tenant_id,user_id,account_id)
        SELECT NEW.tenant_id,NEW.id,m.account_id FROM identity_account_memberships m JOIN identity_tenants t ON t.id=m.tenant_id
        WHERE m.user_id=NEW.id AND m.tenant_id=NEW.tenant_id;
      END`
        },
        {
          sql: `INSERT OR IGNORE INTO billing_account_subjects(tenant_id,user_id,account_id)
        SELECT m.tenant_id,m.user_id,m.account_id FROM identity_account_memberships m
        JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id`
        },
        {
          sql: `UPDATE monthly_budget_records SET record=json_insert(record,
        '$.dispatch_state','untracked','$.reconciliation_state','pending','$.reconciliation_attempts',0,
        '$.reconciliation_next_at',json_extract(record,'$.created_at')) WHERE entity='reservation'`
        }
      ]
    },
    { version: 3, statements: relationalLedger },
    {
      version: 4,
      statements: [
        {
          sql: 'ALTER TABLE monthly_quota_reservations ADD COLUMN rollup_revision INTEGER NOT NULL DEFAULT 0'
        }
      ]
    },
    {
      // Derived as on PostgreSQL; no store ever wrote the plain column.
      version: 5,
      statements: [
        { sql: 'ALTER TABLE teams DROP COLUMN retired_name_owner' },
        {
          sql: 'ALTER TABLE teams ADD COLUMN retired_name_owner TEXT GENERATED ALWAYS AS (CASE WHEN deleted THEN id END) VIRTUAL'
        }
      ]
    }
  ]);
}

const ambiguousUsers =
  'SELECT 1 FROM billing_account_subjects GROUP BY user_id HAVING COUNT(*) > 1';

async function deferAmbiguousAttribution(database: SqliteDatabase): Promise<boolean> {
  const count = Number(
    (await database.query(`SELECT COUNT(*) AS n FROM (${ambiguousUsers})`)).rows[0]!['n']
  );
  if (!count) return false;
  console.warn(
    `[personal-local] billing_account_subject_conflict users=${count}. Keeping the tenant-scoped ledger until cross-tenant user IDs are resolved. The upgrade retries on next open.`
  );
  return true;
}

async function migrateBudget(database: SqliteDatabase): Promise<void> {
  const version = Number(
    (
      await database.query(
        "SELECT version FROM keeco_schema_versions WHERE domain='monthly-budget'"
      )
    ).rows[0]?.['version'] ?? 0
  );
  if (version < 6) {
    await migrateBudgetThroughV5(database);
    // Avoid creating another recovery snapshot on each open of an unresolved ledger.
    if (await deferAmbiguousAttribution(database)) return;
  }
  try {
    await database.migrate(
      'monthly-budget',
      6,
      [
        { sql: `${ambiguousUsers} LIMIT 1`, expectRows: 0 },
        {
          sql: 'CREATE TABLE billing_account_subjects_next(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL PRIMARY KEY,account_id TEXT NOT NULL)'
        },
        {
          sql: 'INSERT INTO billing_account_subjects_next(tenant_id,user_id,account_id) SELECT tenant_id,user_id,account_id FROM billing_account_subjects'
        },
        { sql: 'DROP TABLE billing_account_subjects' },
        { sql: 'ALTER TABLE billing_account_subjects_next RENAME TO billing_account_subjects' },
        {
          sql: 'CREATE INDEX billing_account_subjects_account ON billing_account_subjects(tenant_id,account_id)'
        }
      ],
      { rebuild: true }
    );
  } catch (error) {
    if (
      error instanceof SqliteOwnerError &&
      error.code === 'sqlite_compare_and_swap_failed' &&
      (await deferAmbiguousAttribution(database))
    )
      return;
    throw error;
  }
}

/** The desktop host's budget ledger; it creates the schema the Web host's migrations create. */
export async function openSqliteMonthlyBudget(
  database: SqliteDatabase,
  now?: () => Date
): Promise<SqliteMonthlyBudget> {
  await database.coordinate('schema:monthly-budget', () => migrateBudget(database));
  await migrateSqliteUsageLedger(database);
  const storage = new SqlBudgetStorage(sqliteEngine(database));
  return { storage, service: new MonthlyBudgetEngine(storage, now) };
}
