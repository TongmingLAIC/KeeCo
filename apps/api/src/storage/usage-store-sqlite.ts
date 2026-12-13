import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import { SqlUsageStore, rebuildUsageRollups, type DirectProviderOwnership } from '@keeco/usage';
import type { SqliteMonthlyBudget } from './budget-store-sqlite.js';

const field = (path: string) => `json_extract(record,'$.${path}')`;
const count = (path: string) => `CAST(COALESCE(${field(path)},0) AS INTEGER)`;
/** A JSON amount as 12-place text; a receipt with only micros is converted exactly. */
const costDecimal = (() => {
  const value = `CAST(${field('costDecimal')} AS TEXT)`;
  const micros = `CAST(${field('costMicros')} AS INTEGER)`;
  return `CASE WHEN ${field('costDecimal')} IS NOT NULL THEN
      CASE WHEN instr(${value},'.')=0 THEN ${value}||'.000000000000'
      ELSE substr(${value}||'000000000000',1,instr(${value},'.')+12) END
    WHEN ${field('costMicros')} IS NOT NULL THEN
      CASE WHEN ${micros}<0 THEN '-' ELSE '' END||(abs(${micros})/1000000)||'.'||
      substr('000000'||(abs(${micros})%1000000),-6)||'000000'
    END`;
})();

/** Each JSON receipt becomes the Web host's usage_events row, in place. */
const relationalReceipts = [
  {
    sql: `CREATE TABLE usage_events_relational(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,request_id TEXT NOT NULL,
      subject_user_id TEXT,model_catalog_id TEXT,model_id TEXT NOT NULL,route_id TEXT,provider_id TEXT,protocol TEXT NOT NULL,
      status TEXT NOT NULL,error_code TEXT,prompt_tokens INTEGER NOT NULL,completion_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,cost_micros INTEGER,currency TEXT,created_at TEXT NOT NULL,cost_decimal TEXT,
      usage_detail TEXT NOT NULL,account_id TEXT,funding_kind TEXT,funding_owner_id TEXT,billing_mode TEXT NOT NULL,
      logical_request_id TEXT,attempt_index INTEGER,unit_usage TEXT,legacy_tenant_id TEXT,legacy_user_id TEXT,
      legacy_instance_id TEXT,legacy_team_id TEXT,legacy_status_code INTEGER,legacy_error_reason TEXT,
      legacy_cost_cents INTEGER,legacy_cost TEXT,legacy_application_id TEXT,legacy_app_kind TEXT,legacy_provider TEXT,
      legacy_platform_model TEXT,legacy_upstream_model TEXT,legacy_operation TEXT,legacy_streaming INTEGER,
      legacy_cached_tokens INTEGER,legacy_latency_ms INTEGER,legacy_idempotency_key TEXT,legacy_event_status TEXT,
      legacy_has_usage INTEGER,legacy_attribution_agent_key TEXT,legacy_implicit_cache_hit_tokens INTEGER,
      legacy_explicit_cache_read_tokens INTEGER,legacy_explicit_cache_create_5m_tokens INTEGER,
      legacy_explicit_cache_create_1h_tokens INTEGER,legacy_client_id TEXT,legacy_client_kind TEXT,
      legacy_client_label TEXT,legacy_agent_id TEXT,legacy_agent_name TEXT,legacy_model_name TEXT,legacy_client_app TEXT,
      legacy_client_version TEXT,legacy_client_detection TEXT,legacy_cache_creation_tokens INTEGER,
      legacy_reasoning_tokens INTEGER,legacy_output_image_tokens INTEGER,legacy_billing_status TEXT,
      legacy_billing_error_code TEXT,legacy_provider_key TEXT,legacy_caller_type TEXT,legacy_quota_exempt INTEGER,
      legacy_metered_usage TEXT,legacy_source_schema TEXT,legacy_event_id TEXT,legacy_model_catalog_id TEXT,
      legacy_provider_id TEXT)`
  },
  {
    sql: `INSERT INTO usage_events_relational(id,tenant_id,request_id,subject_user_id,model_catalog_id,model_id,route_id,
      provider_id,protocol,status,error_code,prompt_tokens,completion_tokens,total_tokens,cost_micros,currency,created_at,
      cost_decimal,usage_detail,account_id,funding_kind,funding_owner_id,billing_mode,logical_request_id,attempt_index,unit_usage)
      SELECT id,tenant_id,request_id,${field('subjectUserId')},${field('modelCatalogId')},
        COALESCE(${field('modelId')},''),${field('routeId')},${field('providerId')},COALESCE(${field('protocol')},''),
        COALESCE(${field('status')},''),${field('errorCode')},${count('usage.promptTokens')},
        ${count('usage.completionTokens')},${count('usage.totalTokens')},CAST(${field('costMicros')} AS INTEGER),
        ${field('currency')},created_at,${costDecimal},COALESCE(${field('usage')},'{}'),${field('accountId')},
        ${field('fundingSource.kind')},${field('fundingSource.ownerId')},COALESCE(${field('billingMode')},'legacy'),
        ${field('logicalRequestId')},CAST(${field('attemptIndex')} AS INTEGER),${field('measurements')}
      FROM usage_events`
  },
  { sql: 'DROP TABLE usage_events' },
  { sql: 'ALTER TABLE usage_events_relational RENAME TO usage_events' },
  {
    sql: 'CREATE UNIQUE INDEX usage_events_request_idx ON usage_events (tenant_id, request_id)'
  },
  {
    sql: 'CREATE INDEX usage_events_tenant_time_idx ON usage_events (tenant_id, created_at, id)'
  }
];

export async function migrateSqliteUsageLedger(database: SqliteDatabase): Promise<void> {
  await applyDomainMigrations(database, 'usage-ledger', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE usage_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,request_id TEXT NOT NULL,created_at TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),UNIQUE(tenant_id,request_id))`
        },
        { sql: 'CREATE INDEX usage_events_tenant_time ON usage_events(tenant_id,created_at,seq)' },
        {
          sql: `CREATE TABLE usage_outbox(id TEXT PRIMARY KEY,event TEXT NOT NULL CHECK(json_valid(event)),attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,next_attempt_at TEXT NOT NULL,created_at TEXT NOT NULL,lease_token TEXT)`
        },
        { sql: 'CREATE INDEX usage_outbox_due ON usage_outbox(next_attempt_at,id)' }
      ]
    },
    { version: 2, statements: relationalReceipts, rebuild: true },
    {
      version: 3,
      statements: [
        { sql: 'ALTER TABLE usage_events ADD COLUMN rollup_revision INTEGER' },
        ...['tenant_id', 'request_id', 'account_id', 'subject_user_id'].map((column) => ({
          sql: `ALTER TABLE usage_outbox ADD COLUMN ${column} TEXT`
        })),
        {
          sql: `UPDATE usage_outbox SET tenant_id=json_extract(event,'$.tenantId'),
            request_id=json_extract(event,'$.requestId'),account_id=json_extract(event,'$.accountId'),
            subject_user_id=json_extract(event,'$.subjectUserId')`
        }
      ]
    }
  ]);
  await applyDomainMigrations(database, 'usage-rollup', [
    { version: 1, statements: usageRollupTable.map((sql) => ({ sql })) }
  ]);
  const engine = sqliteEngine(database);
  const empty = !(await engine.query('SELECT 1 FROM usage_rollups LIMIT 1')).rows.length;
  if (empty && (await engine.query('SELECT 1 FROM usage_events LIMIT 1')).rows.length) {
    const reservations = await settledReservations(database);
    await engine.transact((tx) => rebuildUsageRollups(tx, reservations));
  }
}

/** SQLite's form of a declared decimal(38,12) column: canonical text and nothing else. */
const money = (name: string) => {
  const whole = `substr(${name}, 1, length(${name}) - 13)`;
  const digits = `replace(${whole}, '-', '')`;
  return `${name} TEXT NOT NULL CHECK (typeof(${name}) IN ('text', 'null') AND ${name} GLOB '*.${'[0-9]'.repeat(12)}' AND length(${digits}) BETWEEN 1 AND 26 AND ${digits} NOT GLOB '*[^0-9]*' AND ${digits} NOT GLOB '0?*' AND ${whole} IN (${digits}, '-' || ${digits}) AND ${name} <> '-0.000000000000')`;
};

const usageRollupTable = [
  `CREATE TABLE usage_rollups (id TEXT PRIMARY KEY, ${[
    'tenant_id',
    'hour',
    'subject_user_id',
    'account_id',
    'provider_id',
    'model_catalog_id',
    'model_id',
    'agent_id',
    'agent_name',
    'status',
    'operation',
    'instance_id',
    'application_id',
    'team_id',
    'currency'
  ]
    .map((name) => `${name} TEXT NOT NULL`)
    .join(', ')}, ${[
    'exempt',
    'latency_bucket',
    'request_count',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'cached_tokens',
    'implicit_cache_hit_tokens',
    'explicit_cache_read_tokens',
    'explicit_cache_create_tokens',
    'unpriced_count',
    'missing_usage_count',
    'open_count'
  ]
    .map((name) => `${name} INTEGER NOT NULL`)
    .join(
      ', '
    )}, ${money('cost_amount')}, ${money('open_amount')}, ${money('reserved_cost')}, last_at TEXT)`,
  'CREATE INDEX usage_rollups_tenant_hour_idx ON usage_rollups (tenant_id, hour)'
];

/** Whether the budget's reservations, whose settled cost the rollup reads, are migrated here. */
async function settledReservations(database: SqliteDatabase): Promise<boolean> {
  return !!(
    await database.query(
      "SELECT 1 FROM pragma_table_info('monthly_quota_reservations') WHERE name='rollup_revision'"
    )
  ).rows.length;
}

/**
 * The desktop catalog records a provider's owner; a trusted local owner has
 * no cloud account, so without one the owner must be the receipt's subject.
 */
const localDirectProvider: DirectProviderOwnership = async (tx, input, accountId) => {
  const provider = (
    await tx.query('SELECT owner_user_id FROM model_providers WHERE id=? AND tenant_id=?', [
      input.providerId ?? null,
      input.tenantId
    ])
  ).rows[0];
  if (!provider?.['owner_user_id']) return false;
  if (accountId === null) return provider['owner_user_id'] === input.subjectUserId;
  const binding = (
    await tx.query(
      'SELECT account_id FROM billing_account_subjects WHERE tenant_id=? AND user_id=?',
      [input.tenantId, String(provider['owner_user_id'])]
    )
  ).rows[0];
  return binding?.['account_id'] === accountId;
};

/** The desktop host's usage ledger; with its budget, every receipt settles it. */
export async function openSqliteUsageStore(
  database: SqliteDatabase,
  budget?: SqliteMonthlyBudget
): Promise<SqlUsageStore> {
  await migrateSqliteUsageLedger(database);
  const reservations = await settledReservations(database);
  return new SqlUsageStore(
    sqliteEngine(database),
    budget
      ? { budget: budget.service, directProvider: localDirectProvider, reservations }
      : { reservations }
  );
}
