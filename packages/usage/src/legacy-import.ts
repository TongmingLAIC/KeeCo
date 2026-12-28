import { createHash } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { decimalToPicos, formatPicos, picosToMicros } from './money.js';

/**
 * Legacy usage-ledger import (docs/migration/data-mapping.md 计量行:
 * "权威记录原样保留"). Reads the old system's model_usage_events READ-ONLY
 * and projects each row into usage_events owned by the target schema:
 *
 *  - native columns keep the read model working (usage page queries);
 *  - every legacy field is preserved verbatim in its legacy_* column;
 *  - subject_user_id is mapped through identity_migration_map (no invented
 *    users); protocol comes from the model's CURRENT route in the reference
 *    schema (real migrated catalog data), falling back to 'legacy' only when
 *    absent;
 *  - status derives from legacy status_code (2xx succeeded / else failed);
 *    cost_decimal preserves the authoritative decimal amount; cost_micros
 *    is its rounded display projection. Cents are only a legacy fallback.
 *  - idempotent: ON CONFLICT (tenant_id, request_id) DO NOTHING, so re-runs
 *    converge; already-imported rows are reported as conflicts.
 *
 * Plan binding: the source is snapshotted inside one REPEATABLE READ READ
 * ONLY transaction; a digest of that snapshot is printed by every dry-run
 * and MUST be passed back via --plan-digest for apply. A drifted source
 * aborts apply instead of writing mixed-vintage rows.
 *
 * Rehearsal: when targetSchema differs from referenceSchema, the target
 * schema is created if needed and its usage_events is cloned from the
 * reference (LIKE ... INCLUDING ALL) so the rehearsal runs against real
 * structure and real mapping data without touching live rows.
 */

export class LegacyUsageImportError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LegacyUsageImportError';
  }
}

export interface LegacyUsageImportOptions {
  /** Schema owning the legacy model_usage_events table (read-only). */
  readonly sourceSchema: string;
  /** Schema that receives the projected rows. */
  readonly targetSchema: string;
  /** Schema owning identity_migration_map / model_routes. Defaults to targetSchema. */
  readonly referenceSchema?: string;
  /** Tenant id stamped on the native projection columns. */
  readonly tenantId: string;
  /** Default dry-run. Apply requires a reviewed planDigest. */
  readonly mode?: 'dry-run' | 'apply';
  /** Digest printed by the dry-run this apply is bound to. */
  readonly planDigest?: string;
}

export interface LegacyUsageSkippedRow {
  readonly id: string;
  readonly reason: string;
}

export interface LegacyUsageImportReport {
  readonly mode: 'dry-run' | 'apply';
  readonly sourceSchema: string;
  readonly targetSchema: string;
  readonly referenceSchema: string;
  readonly tenantId: string;
  readonly rehearsed: boolean;
  readonly planDigest: string;
  readonly snapshot: {
    readonly count: number;
    readonly tokenSum: string;
    readonly costSum: string;
    readonly maxCreatedAt: string | null;
    readonly capturedAt: string;
  };
  readonly counts: {
    readonly scanned: number;
    readonly insertable: number;
    readonly inserted: number;
    readonly conflicts: number;
    readonly skippedUnmapped: number;
  };
  readonly tokenSums: {
    readonly source: string;
    readonly projected: string;
  };
  readonly verification: {
    /** Sum of total_tokens over the imported request ids in the target. */
    readonly targetTokenSum: string;
    readonly reconciled: boolean;
  } | null;
  readonly skippedSample: readonly LegacyUsageSkippedRow[];
}

export const EVENT_COLUMNS = [
  'id',
  'tenant_id',
  'request_id',
  'subject_user_id',
  'model_catalog_id',
  'model_id',
  'route_id',
  'provider_id',
  'protocol',
  'status',
  'error_code',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cost_micros',
  'cost_decimal',
  'currency',
  'created_at',
  'legacy_tenant_id',
  'legacy_user_id',
  'legacy_instance_id',
  'legacy_team_id',
  'legacy_status_code',
  'legacy_error_reason',
  'legacy_cost_cents',
  'legacy_cost',
  'legacy_application_id',
  'legacy_app_kind',
  'legacy_provider',
  'legacy_platform_model',
  'legacy_upstream_model',
  'legacy_operation',
  'legacy_streaming',
  'legacy_cached_tokens',
  'legacy_latency_ms',
  'legacy_idempotency_key',
  'legacy_event_status',
  'legacy_has_usage',
  'legacy_attribution_agent_key',
  'legacy_implicit_cache_hit_tokens',
  'legacy_explicit_cache_read_tokens',
  'legacy_explicit_cache_create_5m_tokens',
  'legacy_explicit_cache_create_1h_tokens',
  'legacy_client_id',
  'legacy_client_kind',
  'legacy_client_label',
  'legacy_agent_id',
  'legacy_agent_name',
  'legacy_model_name',
  'legacy_client_app',
  'legacy_client_version',
  'legacy_client_detection',
  'legacy_cache_creation_tokens',
  'legacy_reasoning_tokens',
  'legacy_output_image_tokens',
  'legacy_billing_status',
  'legacy_billing_error_code',
  'legacy_provider_key',
  'legacy_caller_type',
  'legacy_quota_exempt',
  'legacy_metered_usage'
] as const;

const INSERT_SQL = `INSERT INTO %TABLE% (${EVENT_COLUMNS.join(', ')})
VALUES (${EVENT_COLUMNS.map((_, i) => `$${i + 1}`).join(',')})
ON CONFLICT (tenant_id, request_id) DO NOTHING`;

interface LegacyUsageEventRow extends QueryResultRow {
  id: string;
  request_id: string;
  user_id: string;
  tenant_id: string | null;
  instance_id: string | null;
  team_id: string | null;
  model_catalog_id: string | null;
  model_id: string | null;
  provider_id: string | null;
  status_code: number | null;
  error_reason: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_cents: string | null;
  cost: string | null;
  cost_currency: string | null;
  created_at: Date;
  application_id: string | null;
  app_kind: string | null;
  provider: string | null;
  platform_model: string | null;
  upstream_model: string | null;
  operation: string | null;
  streaming: boolean | null;
  cached_tokens: number | null;
  latency_ms: number | null;
  idempotency_key: string | null;
  event_status: string | null;
  has_usage: boolean | null;
  attribution_agent_key: string | null;
  implicit_cache_hit_tokens: number | null;
  explicit_cache_read_tokens: number | null;
  explicit_cache_create_5m_tokens: number | null;
  explicit_cache_create_1h_tokens: number | null;
  client_id: string | null;
  client_kind: string | null;
  client_label: string | null;
  agent_id: string | null;
  agent_name: string | null;
  model_name: string | null;
  client_app: string | null;
  client_version: string | null;
  client_detection: string | null;
  cache_creation_tokens: number | null;
  reasoning_tokens: number | null;
  output_image_tokens: number | null;
  billing_status: string | null;
  billing_error_code: string | null;
  provider_key: string | null;
  caller_type: string | null;
  quota_exempt: boolean | null;
  metered_usage: unknown;
}

interface SnapshotSummary {
  readonly count: number;
  readonly tokenSum: string;
  readonly costSum: string;
  readonly maxCreatedAt: string | null;
}

interface UsageSnapshot {
  readonly summary: SnapshotSummary;
  readonly rows: LegacyUsageEventRow[];
}

export const LEGACY_USAGE_IMPORT_USAGE = `Usage:
  node scripts/import-legacy-usage.mjs --config <yaml> --source <schema> --target <schema>
  node scripts/import-legacy-usage.mjs --config <yaml> --source <schema> --target <schema> --apply --plan-digest <hex>

Default is dry-run (zero target writes). --config, --source and --target are required.
There is no implicit YAML path. Configuration is YAML only; environment variables are ignored.
Apply binds to a previously reviewed plan digest. Pass --reference <schema> to rehearse into
an isolated schema cloned from the live one (structure only; live rows are never touched).`;

export interface LegacyUsageImportCliArgs {
  readonly config: string;
  readonly source: string;
  readonly target: string;
  readonly reference?: string;
  readonly tenant?: string;
  readonly apply: boolean;
  readonly planDigest?: string;
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new LegacyUsageImportError('invalid_cli', `${name} requires a value`);
  }
  return value;
}

export function parseLegacyUsageImportCliArgs(argv: string[]): LegacyUsageImportCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    throw new LegacyUsageImportError('usage', LEGACY_USAGE_IMPORT_USAGE);
  }
  const config = flagValue(argv, '--config');
  const source = flagValue(argv, '--source');
  const target = flagValue(argv, '--target');
  if (!config || !source || !target) {
    throw new LegacyUsageImportError('invalid_cli', LEGACY_USAGE_IMPORT_USAGE);
  }
  const reference = flagValue(argv, '--reference');
  const tenant = flagValue(argv, '--tenant');
  const apply = argv.includes('--apply');
  const planDigest = flagValue(argv, '--plan-digest');
  if (apply && !planDigest) {
    throw new LegacyUsageImportError(
      'plan_digest_required',
      'apply requires --plan-digest from a reviewed dry-run'
    );
  }
  if (!apply && planDigest) {
    throw new LegacyUsageImportError(
      'invalid_cli',
      '--plan-digest is only valid together with --apply'
    );
  }
  return {
    config,
    source,
    target,
    ...(reference ? { reference } : {}),
    ...(tenant ? { tenant } : {}),
    apply,
    ...(planDigest ? { planDigest } : {})
  };
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`标识符无效：${name}`);
  return `"${name}"`;
}

function sumTokens(rows: readonly LegacyUsageEventRow[]): string {
  let total = 0n;
  for (const row of rows) total += BigInt(row.total_tokens ?? 0);
  return total.toString();
}

function digestOf(summary: SnapshotSummary): string {
  const canonical = JSON.stringify({
    count: summary.count,
    tokenSum: summary.tokenSum,
    costSum: summary.costSum,
    maxCreatedAt: summary.maxCreatedAt
  });
  return createHash('sha256').update(canonical).digest('hex');
}

async function captureSnapshot(client: PoolClient, sourceSchema: string): Promise<UsageSnapshot> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const aggregate = await client.query<{
      count: string;
      token_sum: string | null;
      cost_sum: string | null;
      max_created: Date | null;
    }>(
      `SELECT count(*) AS count,
              sum(total_tokens)::text AS token_sum,
              sum(coalesce(cost, cost_cents::numeric/100))::text AS cost_sum,
              max(created_at) AS max_created
         FROM ${quoteIdent(sourceSchema)}.model_usage_events`
    );
    const rows = (
      await client.query<LegacyUsageEventRow>(
        `SELECT * FROM ${quoteIdent(sourceSchema)}.model_usage_events ORDER BY created_at, id`
      )
    ).rows;
    await client.query('COMMIT');
    const head = aggregate.rows[0]!;
    return {
      summary: {
        count: Number(head.count),
        tokenSum: head.token_sum ?? '0',
        costSum: head.cost_sum ?? '0',
        maxCreatedAt: head.max_created ? head.max_created.toISOString() : null
      },
      rows
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Clones the usage_events STRUCTURE (no rows) for rehearsal targets. */
async function ensureRehearsalStructure(
  pool: Pool,
  referenceSchema: string,
  targetSchema: string
): Promise<boolean> {
  if (referenceSchema === targetSchema) return false;
  const reference = quoteIdent(referenceSchema);
  const target = quoteIdent(targetSchema);
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${target}`);
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ${target}.usage_events (LIKE ${reference}.usage_events INCLUDING ALL)`
  );
  return true;
}

export function projectRow(
  row: LegacyUsageEventRow,
  tenantId: string,
  identityUserId: string,
  protocol: string
): unknown[] {
  const status =
    row.status_code !== null && row.status_code >= 200 && row.status_code < 300
      ? 'succeeded'
      : 'failed';
  const amount =
    row.cost !== null
      ? decimalToPicos(row.cost)
      : row.cost_cents !== null
        ? BigInt(row.cost_cents) * 10_000_000_000n
        : null;
  return [
    row.id, // id verbatim (stable, idempotent)
    tenantId,
    row.request_id,
    identityUserId,
    row.model_catalog_id,
    row.model_id,
    null, // route_id: legacy ledger never recorded it; no fabrication
    row.provider_id,
    protocol,
    status,
    row.error_reason,
    row.prompt_tokens,
    row.completion_tokens,
    row.total_tokens,
    amount === null ? null : picosToMicros(amount).toString(),
    amount === null ? null : formatPicos(amount),
    row.cost_currency,
    row.created_at,
    // legacy_* verbatim block
    row.tenant_id,
    row.user_id,
    row.instance_id,
    row.team_id,
    row.status_code,
    row.error_reason,
    row.cost_cents,
    row.cost,
    row.application_id,
    row.app_kind,
    row.provider,
    row.platform_model,
    row.upstream_model,
    row.operation,
    row.streaming,
    row.cached_tokens,
    row.latency_ms,
    row.idempotency_key,
    row.event_status,
    row.has_usage,
    row.attribution_agent_key,
    row.implicit_cache_hit_tokens,
    row.explicit_cache_read_tokens,
    row.explicit_cache_create_5m_tokens,
    row.explicit_cache_create_1h_tokens,
    row.client_id,
    row.client_kind,
    row.client_label,
    row.agent_id,
    row.agent_name,
    row.model_name,
    row.client_app,
    row.client_version,
    row.client_detection,
    row.cache_creation_tokens,
    row.reasoning_tokens,
    row.output_image_tokens,
    row.billing_status,
    row.billing_error_code,
    row.provider_key,
    row.caller_type,
    row.quota_exempt,
    row.metered_usage === null || row.metered_usage === undefined
      ? null
      : JSON.stringify(row.metered_usage)
  ];
}

export async function importLegacyUsage(
  pool: Pool,
  options: LegacyUsageImportOptions
): Promise<LegacyUsageImportReport> {
  const sourceSchema = quoteIdent(options.sourceSchema).slice(1, -1);
  const targetSchema = quoteIdent(options.targetSchema).slice(1, -1);
  const referenceSchema = options.referenceSchema
    ? quoteIdent(options.referenceSchema).slice(1, -1)
    : targetSchema;
  const tenantId = options.tenantId;
  if (!tenantId) throw new LegacyUsageImportError('invalid_options', 'tenantId is required');
  const mode = options.mode ?? 'dry-run';

  const rehearsed = await ensureRehearsalStructure(pool, referenceSchema, targetSchema);

  const capture = await pool.connect();
  let snapshot: UsageSnapshot;
  try {
    snapshot = await captureSnapshot(capture, sourceSchema);
  } finally {
    capture.release();
  }
  const planDigest = digestOf(snapshot.summary);

  if (mode === 'apply') {
    if (!options.planDigest) {
      throw new LegacyUsageImportError(
        'plan_digest_required',
        'apply requires the planDigest printed by the dry-run'
      );
    }
    if (options.planDigest !== planDigest) {
      throw new LegacyUsageImportError(
        'source_drift',
        `source drifted since the dry-run: expected ${options.planDigest}, recomputed ${planDigest}`
      );
    }
  }

  const [userMap, routes] = await Promise.all([
    pool.query<{ legacy_user_id: string; identity_user_id: string }>(
      `SELECT legacy_user_id, identity_user_id
         FROM ${quoteIdent(referenceSchema)}.identity_migration_map
        WHERE identity_user_id IS NOT NULL`
    ),
    pool.query<{ model_catalog_id: string; protocol: string }>(
      `SELECT DISTINCT ON (model_catalog_id) model_catalog_id, protocol
         FROM ${quoteIdent(referenceSchema)}.model_routes
        WHERE model_catalog_id IS NOT NULL
        ORDER BY model_catalog_id, created_at`
    )
  ]);
  const userByLegacy = new Map(userMap.rows.map((r) => [r.legacy_user_id, r.identity_user_id]));
  const protocolByModel = new Map(routes.rows.map((r) => [r.model_catalog_id, r.protocol]));

  const existing = new Set(
    (
      await pool.query<{ request_id: string }>(
        `SELECT request_id FROM ${quoteIdent(targetSchema)}.usage_events WHERE tenant_id = $1`,
        [tenantId]
      )
    ).rows.map((r) => r.request_id)
  );

  const skipped: LegacyUsageSkippedRow[] = [];
  const projectedRows: { row: LegacyUsageEventRow; identityUserId: string; protocol: string }[] =
    [];
  for (const row of snapshot.rows) {
    const identityUserId = userByLegacy.get(row.user_id);
    if (!identityUserId) {
      skipped.push({ id: row.id, reason: `no identity mapping for legacy user ${row.user_id}` });
      continue;
    }
    projectedRows.push({
      row,
      identityUserId,
      protocol: row.model_catalog_id
        ? (protocolByModel.get(row.model_catalog_id) ?? 'legacy')
        : 'legacy'
    });
  }
  const insertableRows = projectedRows.filter(({ row }) => !existing.has(row.request_id));
  const tokenSums = {
    source: sumTokens(snapshot.rows),
    projected: sumTokens(insertableRows.map(({ row }) => row))
  };

  const reportBase = {
    mode,
    sourceSchema,
    targetSchema,
    referenceSchema,
    tenantId,
    rehearsed,
    planDigest,
    snapshot: {
      count: snapshot.summary.count,
      tokenSum: snapshot.summary.tokenSum,
      costSum: snapshot.summary.costSum,
      maxCreatedAt: snapshot.summary.maxCreatedAt,
      capturedAt: new Date().toISOString()
    },
    tokenSums
  };

  if (mode === 'dry-run') {
    return {
      ...reportBase,
      counts: {
        scanned: snapshot.rows.length,
        insertable: insertableRows.length,
        inserted: 0,
        conflicts: projectedRows.length - insertableRows.length,
        skippedUnmapped: skipped.length
      },
      verification: null,
      skippedSample: skipped.slice(0, 5)
    };
  }

  const target = quoteIdent(targetSchema);
  const insertSql = INSERT_SQL.replace('%TABLE%', `${target}.usage_events`);
  const client = await pool.connect();
  let inserted = 0;
  let conflicts = 0;
  try {
    await client.query('BEGIN');
    for (const { row, identityUserId, protocol } of insertableRows) {
      const result = await client.query(
        insertSql,
        projectRow(row, tenantId, identityUserId, protocol)
      );
      if (result.rowCount === 1) inserted += 1;
      else conflicts += 1;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  // Post-write verification: the target's token sum over the imported request
  // ids must equal the source's token sum over the same rows. No smoke data.
  const importedRequestIds = insertableRows.map(({ row }) => row.request_id);
  const targetSum = await pool.query<{ token_sum: string | null }>(
    `SELECT sum(total_tokens)::text AS token_sum
       FROM ${target}.usage_events
      WHERE tenant_id = $1 AND request_id = ANY($2)`,
    [tenantId, importedRequestIds]
  );
  const expectedSum = sumTokens(insertableRows.map(({ row }) => row));
  const targetTokenSum = targetSum.rows[0]?.token_sum ?? '0';

  return {
    ...reportBase,
    counts: {
      scanned: snapshot.rows.length,
      insertable: insertableRows.length,
      inserted,
      conflicts,
      skippedUnmapped: skipped.length
    },
    verification: { targetTokenSum, reconciled: targetTokenSum === expectedSum },
    skippedSample: skipped.slice(0, 5)
  };
}
