import type { Pool, PoolClient, QueryResultRow } from 'pg';
import {
  type ImportCounts,
  type LegacyImportPlan,
  type LegacySnapshot,
  type LegacyTableName,
  type TargetInventory,
  assertTargetAcceptsPlan,
  assertTargetMatchesPlan
} from './legacy-import-plan.js';
import { qualifyTable } from './legacy-import-schema.js';
import { stringifyJsonLossless } from './legacy-import-values.js';
import type {
  LegacyImportApplyResult,
  LegacyImportBatchRecord,
  LegacyImportCheckpoint,
  LegacyImportStore
} from './legacy-import-store.js';

/**
 * Candidate ledger DDL (mirrors docs/verification/M01b-schema.sql). Codex
 * numbers this into migrations/; rehearsal creates it inside the owned target
 * schema only.
 */
export const IMPORT_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS model_catalog_import_batches (
  id text PRIMARY KEY,
  source_schema text NOT NULL,
  target_schema text NOT NULL,
  transform_version text NOT NULL,
  snapshot_digest text NOT NULL,
  plan_digest text NOT NULL,
  status text NOT NULL,
  source_counts jsonb NOT NULL,
  selected_counts jsonb NOT NULL,
  written_counts jsonb NOT NULL,
  verified_counts jsonb NOT NULL,
  owner_marker text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS model_catalog_import_checkpoints (
  batch_id text NOT NULL REFERENCES model_catalog_import_batches(id) ON DELETE CASCADE,
  table_name text NOT NULL,
  last_id text,
  written integer NOT NULL,
  status text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, table_name)
);
`.trim();

const TS_UTC = `to_char($COL AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS $COL`;

function tsUtc(column: string): string {
  return TS_UTC.replaceAll('$COL', column);
}

function jsonbText(column: string): string {
  return `${column}::text AS ${column}`;
}

function numericText(column: string): string {
  return `${column}::text AS ${column}`;
}

function jsonParam(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return stringifyJsonLossless(value, field);
}

const PROVIDER_SOURCE_COLUMNS = `id, tenant_id, provider_key, name, base_url, credential_ref,
  ${numericText('rpm_limit')}, ${numericText('tpm_limit')}, status, owner_user_id, deleted,
  ${tsUtc('created_at')}, ${tsUtc('updated_at')}`;

const MODEL_SOURCE_COLUMNS = `id, tenant_id, provider_id, owner_user_id, model_id, legacy_model_ids,
  upstream_model_id, upstream_model_name, base_model_name, display_name, model_vendor,
  model_types, model_features, ${jsonbText('protocol_capabilities')}, ${jsonbText('parameter_policy')},
  model_spec_id, web_search_enabled, ${numericText('context_length')}, ${numericText('max_output_tokens')},
  model_source, price_currency, input_price_currency, output_price_currency, cache_price_currency,
  ${jsonbText('inference_pricing')}, ${numericText('input_price_per_1k')}, ${numericText('output_price_per_1k')},
  ${numericText('cache_price_cents_per_1k')}, ${numericText('implicit_cache_hit_price_per_1k')},
  ${numericText('explicit_cache_read_price_per_1k')}, ${numericText('cache_creation_price_per_1k')},
  ${numericText('reasoning_output_price_per_1k')}, ${numericText('image_output_price_per_1k')},
  status, deleted, ${tsUtc('created_at')}, ${tsUtc('updated_at')}`;

const ROUTE_SOURCE_COLUMNS = `id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
  priority, weight, compliance_tags, ${jsonbText('protocol_capabilities')}, ${jsonbText('parameter_policy')},
  status, route_kind, ${tsUtc('created_at')}, ${tsUtc('updated_at')}`;

const GRANT_SOURCE_COLUMNS = `id, tenant_id, model_catalog_id, scope, subject_id, status, ${tsUtc('created_at')}`;

const TARGET_PROVIDER_COLUMNS = `id, tenant_id, provider_key, name, base_url, credential_ref,
  rpm_limit, tpm_limit, status, owner_user_id, deleted, created_at, updated_at`;

const TARGET_PROVIDER_SELECT = `id, tenant_id, provider_key, name, base_url, credential_ref,
  ${numericText('rpm_limit')}, ${numericText('tpm_limit')}, status, owner_user_id, deleted,
  ${tsUtc('created_at')}, ${tsUtc('updated_at')}`;

const TARGET_MODEL_COLUMNS = `id, tenant_id, provider_id, owner_user_id, model_id,
  upstream_model_id, upstream_model_name, base_model_name, name, model_vendor,
  protocol_capabilities, web_search_enabled, context_length,
  max_output_tokens, model_source, pricing, status, deleted, created_at, updated_at`;

function modelList(targetSchema: string, field: string, column: string): string {
  return `COALESCE((SELECT array_agg(l.value ORDER BY l.position)
    FROM ${qualifyTable(targetSchema, 'model_list_values')} l
    WHERE l.model_id = m.id AND l.field = '${field}'), '{}'::text[]) AS ${column}`;
}

function targetModels(targetSchema: string): string {
  return `SELECT id, tenant_id, provider_id, owner_user_id, model_id,
  ${modelList(targetSchema, 'legacy_model_id', 'legacy_model_ids')},
  upstream_model_id, upstream_model_name, base_model_name, name #>> '{}' AS display_name, model_vendor,
  ${modelList(targetSchema, 'model_type', 'model_types')},
  ${modelList(targetSchema, 'model_feature', 'model_features')},
  ${jsonbText('protocol_capabilities')}, web_search_enabled,
  ${numericText('context_length')}, ${numericText('max_output_tokens')}, model_source,
  ${jsonbText('pricing')}, status, deleted, ${tsUtc('created_at')}, ${tsUtc('updated_at')}
  FROM ${qualifyTable(targetSchema, 'models')} m ORDER BY id`;
}

const TARGET_ROUTE_COLUMNS = `id, tenant_id, model_catalog_id, provider_id, upstream_model_id,
  priority, weight, protocol_capabilities, protocol, status, route_kind,
  deleted, created_at, updated_at`;

function targetRoutes(targetSchema: string): string {
  return `SELECT id, tenant_id, model_catalog_id, provider_id, upstream_model_id, priority, weight,
  COALESCE((SELECT array_agg(t.tag ORDER BY t.position)
    FROM ${qualifyTable(targetSchema, 'model_route_compliance_tags')} t
    WHERE t.route_id = r.id), '{}'::text[]) AS compliance_tags,
  ${jsonbText('protocol_capabilities')}, protocol, status, route_kind,
  deleted, ${tsUtc('created_at')}, ${tsUtc('updated_at')}
  FROM ${qualifyTable(targetSchema, 'model_routes')} r ORDER BY id`;
}

/** Stores a model's legacy ids, types and features as its list rows. */
export async function insertModelLists(
  client: Pick<PoolClient, 'query'>,
  table: string,
  model: {
    readonly id: string;
    readonly legacy_model_ids: readonly string[];
    readonly model_types: readonly string[];
    readonly model_features: readonly string[];
  }
): Promise<void> {
  await client.query(
    `INSERT INTO ${table} (model_id, field, position, value)
     SELECT $1, list.field, item.ordinality - 1, item.value
       FROM (VALUES ('legacy_model_id', $2::text[]), ('model_type', $3::text[]),
         ('model_feature', $4::text[])) AS list(field, items)
      CROSS JOIN LATERAL unnest(list.items) WITH ORDINALITY AS item(value, ordinality)`,
    [model.id, model.legacy_model_ids, model.model_types, model.model_features]
  );
}

/** Stores a route's compliance tags as its tag rows. */
export async function insertRouteTags(
  client: Pick<PoolClient, 'query'>,
  table: string,
  route: { readonly id: string; readonly compliance_tags: readonly string[] }
): Promise<void> {
  await client.query(
    `INSERT INTO ${table} (route_id, position, tag)
     SELECT $1, item.ordinality - 1, item.value
       FROM unnest($2::text[]) WITH ORDINALITY AS item(value, ordinality)`,
    [route.id, route.compliance_tags]
  );
}

const GRANT_TARGET_SELECT = `id, tenant_id, model_catalog_id, scope, subject_id, status, deleted,
  ${tsUtc('created_at')}`;

function rowsOf(result: { rows: QueryResultRow[] }): Record<string, unknown>[] {
  return result.rows.map((row) => ({ ...row }));
}

function inventoryFrom(rows: Record<string, unknown>[]): Map<string, Record<string, unknown>> {
  return new Map(rows.map((row) => [String(row['id'] ?? ''), row]));
}

function schemaSearchPath(targetSchema: string): string {
  return qualifyTable(targetSchema, 'model_providers').split('.')[0]!;
}

const ZERO_COUNTS: ImportCounts = { providers: 0, models: 0, routes: 0, grants: 0 };

function isUndefinedTable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === '42P01'
  );
}

function applyResult(
  batch: LegacyImportBatchRecord,
  checkpoints: readonly LegacyImportCheckpoint[],
  proof: ReturnType<typeof assertTargetMatchesPlan>,
  written: ImportCounts
): LegacyImportApplyResult {
  return {
    batch,
    checkpoints,
    verified: {
      providers: proof.providers,
      models: proof.models,
      routes: proof.routes,
      grants: proof.grants
    },
    written,
    targetFieldDigests: proof.fieldDigests,
    targetRowDigests: proof.rowDigests
  };
}

export class PgLegacyImportStore implements LegacyImportStore {
  constructor(private readonly pool: Pool) {}

  async captureSnapshot(sourceSchema: string): Promise<LegacySnapshot> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const providers = await client.query(
        `SELECT ${PROVIDER_SOURCE_COLUMNS} FROM ${qualifyTable(sourceSchema, 'model_providers')} ORDER BY id`
      );
      const models = await client.query(
        `SELECT ${MODEL_SOURCE_COLUMNS} FROM ${qualifyTable(sourceSchema, 'models')} ORDER BY id`
      );
      const routes = await client.query(
        `SELECT ${ROUTE_SOURCE_COLUMNS} FROM ${qualifyTable(sourceSchema, 'model_routes')} ORDER BY id`
      );
      const grants = await client.query(
        `SELECT ${GRANT_SOURCE_COLUMNS} FROM ${qualifyTable(sourceSchema, 'model_grants')} ORDER BY id`
      );
      await client.query('COMMIT');
      return {
        sourceSchema,
        capturedAt: new Date().toISOString(),
        providers: rowsOf(providers),
        models: rowsOf(models),
        routes: rowsOf(routes),
        grants: rowsOf(grants)
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Surface the original capture error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async readTargetInventory(targetSchema: string): Promise<TargetInventory> {
    const providers = await this.pool.query(
      `SELECT ${TARGET_PROVIDER_SELECT} FROM ${qualifyTable(targetSchema, 'model_providers')} ORDER BY id`
    );
    const models = await this.pool.query(targetModels(targetSchema));
    const routes = await this.pool.query(targetRoutes(targetSchema));
    const grants = await this.pool.query(
      `SELECT ${GRANT_TARGET_SELECT} FROM ${qualifyTable(targetSchema, 'model_grants')} ORDER BY id`
    );
    return {
      providers: inventoryFrom(rowsOf(providers)),
      models: inventoryFrom(rowsOf(models)),
      routes: inventoryFrom(rowsOf(routes)),
      grants: inventoryFrom(rowsOf(grants))
    };
  }

  async findCompletedBatch(
    targetSchema: string,
    planDigest: string
  ): Promise<LegacyImportBatchRecord | null> {
    try {
      const result = await this.pool.query(
        `SELECT id, source_schema, target_schema, transform_version, snapshot_digest, plan_digest,
                status, source_counts, selected_counts, written_counts, verified_counts, owner_marker
           FROM ${qualifyTable(targetSchema, 'model_catalog_import_batches')}
          WHERE plan_digest = $1 AND status = 'completed'
          ORDER BY created_at DESC
          LIMIT 1`,
        [planDigest]
      );
      const row = result.rows[0];
      return row ? batchFromRow(row) : null;
    } catch (error) {
      if (isUndefinedTable(error)) return null;
      throw error;
    }
  }

  async applyPlan(
    plan: LegacyImportPlan,
    options: { ownerMarker: string; simulateFailureAfter?: LegacyTableName }
  ): Promise<LegacyImportApplyResult> {
    const client = await this.pool.connect();
    const batchId = `m01b_${plan.planDigest.slice(0, 24)}`;
    const checkpoints: LegacyImportCheckpoint[] = [];
    try {
      await client.query('BEGIN');
      await this.lockCatalog(client, plan.targetSchema);
      await this.ensureLedger(client, plan.targetSchema);
      const completed = await this.selectCompletedBatch(client, plan.targetSchema, plan.planDigest);
      const inventory = await this.readTargetInventoryOn(client, plan.targetSchema);
      if (completed) {
        const proof = assertTargetMatchesPlan(plan, inventory);
        await client.query('COMMIT');
        return applyResult(completed, [], proof, ZERO_COUNTS);
      }
      assertTargetAcceptsPlan(plan, inventory);
      await client.query(
        `INSERT INTO ${qualifyTable(plan.targetSchema, 'model_catalog_import_batches')}
          (id, source_schema, target_schema, transform_version, snapshot_digest, plan_digest,
           status, source_counts, selected_counts, written_counts, verified_counts, owner_marker)
         VALUES ($1,$2,$3,$4,$5,$6,'in_progress',$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET
           status = 'in_progress', updated_at = now()`,
        [
          batchId,
          plan.sourceSchema,
          plan.targetSchema,
          plan.transformVersion,
          plan.snapshotDigest,
          plan.planDigest,
          plan.sourceCounts,
          plan.selectedCounts,
          { providers: 0, models: 0, routes: 0, grants: 0 },
          { providers: 0, models: 0, routes: 0, grants: 0 },
          options.ownerMarker
        ]
      );

      await this.upsertProviders(client, plan, inventory, checkpoints);
      this.maybeInterrupt(options.simulateFailureAfter, 'providers');
      await this.upsertModels(client, plan, inventory, checkpoints);
      this.maybeInterrupt(options.simulateFailureAfter, 'models');
      await this.upsertRoutes(client, plan, inventory, checkpoints);
      this.maybeInterrupt(options.simulateFailureAfter, 'routes');
      await this.upsertGrants(client, plan, inventory, checkpoints);
      this.maybeInterrupt(options.simulateFailureAfter, 'grants');

      const verifiedInventory = await this.readTargetInventoryOn(client, plan.targetSchema);
      const proof = assertTargetMatchesPlan(plan, verifiedInventory);
      for (const checkpoint of checkpoints) {
        await client.query(
          `UPDATE ${qualifyTable(plan.targetSchema, 'model_catalog_import_checkpoints')}
              SET status = 'verified', updated_at = now()
            WHERE batch_id = $1 AND table_name = $2`,
          [batchId, checkpoint.tableName]
        );
        checkpoint.status = 'verified';
      }
      const verifiedCounts = {
        providers: proof.providers.length,
        models: proof.models.length,
        routes: proof.routes.length,
        grants: proof.grants.length
      };
      await client.query(
        `UPDATE ${qualifyTable(plan.targetSchema, 'model_catalog_import_batches')}
            SET status = 'completed', written_counts = $2, verified_counts = $3, updated_at = now()
          WHERE id = $1`,
        [batchId, plan.selectedCounts, verifiedCounts]
      );
      await client.query('COMMIT');
      return applyResult(
        {
          id: batchId,
          sourceSchema: plan.sourceSchema,
          targetSchema: plan.targetSchema,
          transformVersion: plan.transformVersion,
          snapshotDigest: plan.snapshotDigest,
          planDigest: plan.planDigest,
          status: 'completed',
          sourceCounts: plan.sourceCounts,
          selectedCounts: plan.selectedCounts,
          writtenCounts: plan.selectedCounts,
          verifiedCounts,
          ownerMarker: options.ownerMarker
        },
        checkpoints,
        proof,
        plan.selectedCounts
      );
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Original error is the interrupt or write failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private maybeInterrupt(after: LegacyTableName | undefined, table: LegacyTableName): void {
    if (after === table) throw new Error(`simulated interrupt after ${table}`);
  }

  private async lockCatalog(client: PoolClient, targetSchema: string): Promise<void> {
    await client.query(
      `LOCK TABLE
        ${qualifyTable(targetSchema, 'model_providers')},
        ${qualifyTable(targetSchema, 'models')},
        ${qualifyTable(targetSchema, 'model_routes')},
        ${qualifyTable(targetSchema, 'model_grants')}
      IN EXCLUSIVE MODE`
    );
  }

  private async selectCompletedBatch(
    client: PoolClient,
    targetSchema: string,
    planDigest: string
  ): Promise<LegacyImportBatchRecord | null> {
    const result = await client.query(
      `SELECT id, source_schema, target_schema, transform_version, snapshot_digest, plan_digest,
              status, source_counts, selected_counts, written_counts, verified_counts, owner_marker
         FROM ${qualifyTable(targetSchema, 'model_catalog_import_batches')}
        WHERE plan_digest = $1 AND status = 'completed'
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE`,
      [planDigest]
    );
    const row = result.rows[0];
    return row ? batchFromRow(row) : null;
  }

  private async readTargetInventoryOn(
    client: PoolClient,
    targetSchema: string
  ): Promise<TargetInventory> {
    const providers = await client.query(
      `SELECT ${TARGET_PROVIDER_SELECT} FROM ${qualifyTable(targetSchema, 'model_providers')} ORDER BY id`
    );
    const models = await client.query(targetModels(targetSchema));
    const routes = await client.query(targetRoutes(targetSchema));
    const grants = await client.query(
      `SELECT ${GRANT_TARGET_SELECT} FROM ${qualifyTable(targetSchema, 'model_grants')} ORDER BY id`
    );
    return {
      providers: inventoryFrom(rowsOf(providers)),
      models: inventoryFrom(rowsOf(models)),
      routes: inventoryFrom(rowsOf(routes)),
      grants: inventoryFrom(rowsOf(grants))
    };
  }

  private async ensureLedger(client: PoolClient, targetSchema: string): Promise<void> {
    await client.query(`SET LOCAL search_path TO ${schemaSearchPath(targetSchema)}`);
    await client.query(IMPORT_LEDGER_SQL);
  }

  private async recordCheckpoint(
    client: PoolClient,
    plan: LegacyImportPlan,
    checkpoints: LegacyImportCheckpoint[],
    table: LegacyTableName,
    lastId: string | null,
    written: number
  ): Promise<void> {
    const batchId = `m01b_${plan.planDigest.slice(0, 24)}`;
    await client.query(
      `INSERT INTO ${qualifyTable(plan.targetSchema, 'model_catalog_import_checkpoints')}
        (batch_id, table_name, last_id, written, status)
       VALUES ($1,$2,$3,$4,'written')
       ON CONFLICT (batch_id, table_name) DO UPDATE SET
         last_id = EXCLUDED.last_id, written = EXCLUDED.written, status = 'written', updated_at = now()`,
      [batchId, table, lastId, written]
    );
    checkpoints.push({ tableName: table, lastId, written, status: 'written' });
  }

  private async upsertProviders(
    client: PoolClient,
    plan: LegacyImportPlan,
    inventory: TargetInventory,
    checkpoints: LegacyImportCheckpoint[]
  ): Promise<void> {
    const table = qualifyTable(plan.targetSchema, 'model_providers');
    for (const row of plan.selected.providers) {
      if (inventory.providers.has(row.id)) continue;
      await client.query(
        `INSERT INTO ${table} (${TARGET_PROVIDER_COLUMNS})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11::timestamptz,$12::timestamptz)`,
        [
          row.id,
          row.tenant_id,
          row.provider_key,
          row.name,
          row.base_url,
          row.credential_ref,
          row.rpm_limit,
          row.tpm_limit,
          row.status,
          row.owner_user_id,
          row.created_at,
          row.updated_at
        ]
      );
    }
    await this.recordCheckpoint(
      client,
      plan,
      checkpoints,
      'providers',
      plan.selected.providers.at(-1)?.id ?? null,
      plan.selected.providers.length
    );
  }

  private async upsertModels(
    client: PoolClient,
    plan: LegacyImportPlan,
    inventory: TargetInventory,
    checkpoints: LegacyImportCheckpoint[]
  ): Promise<void> {
    const table = qualifyTable(plan.targetSchema, 'models');
    const lists = qualifyTable(plan.targetSchema, 'model_list_values');
    for (const row of plan.selected.models) {
      if (inventory.models.has(row.id)) continue;
      await client.query(
        `INSERT INTO ${table} (${TARGET_MODEL_COLUMNS})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13::bigint,$14,$15,$16::jsonb,$17,false,$18::timestamptz,$19::timestamptz)`,
        [
          row.id,
          row.tenant_id,
          row.provider_id,
          row.owner_user_id,
          row.model_id,
          row.upstream_model_id,
          row.upstream_model_name,
          row.base_model_name,
          JSON.stringify(row.display_name),
          row.model_vendor,
          jsonParam(row.protocol_capabilities, `models.${row.id}.protocol_capabilities`),
          row.web_search_enabled,
          row.context_length,
          row.max_output_tokens,
          row.model_source,
          jsonParam(row.pricing, `models.${row.id}.pricing`),
          row.status,
          row.created_at,
          row.updated_at
        ]
      );
      await insertModelLists(client, lists, row);
    }
    await this.recordCheckpoint(
      client,
      plan,
      checkpoints,
      'models',
      plan.selected.models.at(-1)?.id ?? null,
      plan.selected.models.length
    );
  }

  private async upsertRoutes(
    client: PoolClient,
    plan: LegacyImportPlan,
    inventory: TargetInventory,
    checkpoints: LegacyImportCheckpoint[]
  ): Promise<void> {
    const table = qualifyTable(plan.targetSchema, 'model_routes');
    const tags = qualifyTable(plan.targetSchema, 'model_route_compliance_tags');
    for (const row of plan.selected.routes) {
      if (inventory.routes.has(row.id)) continue;
      await client.query(
        `INSERT INTO ${table} (${TARGET_ROUTE_COLUMNS})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,false,$12::timestamptz,$13::timestamptz)`,
        [
          row.id,
          row.tenant_id,
          row.model_catalog_id,
          row.provider_id,
          row.upstream_model_id,
          row.priority,
          row.weight,
          jsonParam(row.protocol_capabilities, `model_routes.${row.id}.protocol_capabilities`),
          row.protocol,
          row.status,
          row.route_kind,
          row.created_at,
          row.updated_at
        ]
      );
      await insertRouteTags(client, tags, row);
    }
    await this.recordCheckpoint(
      client,
      plan,
      checkpoints,
      'routes',
      plan.selected.routes.at(-1)?.id ?? null,
      plan.selected.routes.length
    );
  }

  private async upsertGrants(
    client: PoolClient,
    plan: LegacyImportPlan,
    inventory: TargetInventory,
    checkpoints: LegacyImportCheckpoint[]
  ): Promise<void> {
    const table = qualifyTable(plan.targetSchema, 'model_grants');
    for (const row of plan.selected.grants) {
      if (inventory.grants.has(row.id)) continue;
      await client.query(
        `INSERT INTO ${table} (id, tenant_id, model_catalog_id, scope, subject_id, status, deleted, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,false,$7::timestamptz)`,
        [
          row.id,
          row.tenant_id,
          row.model_catalog_id,
          row.scope,
          row.subject_id,
          row.status,
          row.created_at
        ]
      );
    }
    await this.recordCheckpoint(
      client,
      plan,
      checkpoints,
      'grants',
      plan.selected.grants.at(-1)?.id ?? null,
      plan.selected.grants.length
    );
  }
}

function batchFromRow(row: QueryResultRow): LegacyImportBatchRecord {
  return {
    id: String(row['id']),
    sourceSchema: String(row['source_schema']),
    targetSchema: String(row['target_schema']),
    transformVersion: String(row['transform_version']),
    snapshotDigest: String(row['snapshot_digest']),
    planDigest: String(row['plan_digest']),
    status: row['status'] as LegacyImportBatchRecord['status'],
    sourceCounts: row['source_counts'],
    selectedCounts: row['selected_counts'],
    writtenCounts: row['written_counts'],
    verifiedCounts: row['verified_counts'],
    ownerMarker: String(row['owner_marker'])
  };
}
