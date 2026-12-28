import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { EVENT_COLUMNS, projectRow } from './legacy-import.js';

/** Multi-tenant history import. Never replay history through monthly settlement:
 * the independently imported monthly balances already include these charges. */
export async function importProductionUsage(
  pool: Pool,
  options: {
    sourceSchema: string;
    apply?: boolean;
    planDigest?: string;
  }
) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.sourceSchema)) throw new Error('源 schema 无效。');
  const source = `"${options.sourceSchema}"`;
  const client = await pool.connect();
  const report = {
    apply: options.apply ?? false,
    scanned: 0,
    inserted: 0,
    alreadyMapped: 0,
    historicalModels: 0,
    historicalProviders: 0,
    planDigest: '',
    reconciled: false
  };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    if (
      (await client.query('SELECT current_schema() AS name')).rows[0].name === options.sourceSchema
    )
      throw new Error('源与目标不能相同。');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('production-usage-import'))"
    );
    report.planDigest = (
      await client.query(
        `SELECT md5(coalesce(string_agg(md5(e::text),'' ORDER BY id),'')) AS digest FROM ${source}.model_usage_events e`
      )
    ).rows[0].digest;
    if (options.apply && options.planDigest !== report.planDigest)
      throw new Error('用量源在试运行后已变化。');
    const tenants = new Map(
      (
        await client.query(
          'SELECT legacy_tenant_id,identity_tenant_id FROM identity_tenant_migration_map WHERE source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [r.legacy_tenant_id, r.identity_tenant_id])
    );
    const users = new Map(
      (
        await client.query('SELECT legacy_user_id,identity_user_id FROM identity_migration_map')
      ).rows.map((r) => [r.legacy_user_id, r.identity_user_id])
    );
    const catalog = new Map(
      (
        await client.query(
          'SELECT source_table,source_id,target_id FROM model_catalog_migration_map WHERE source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [`${r.source_table}/${r.source_id}`, r.target_id])
    );
    const protocols = new Map(
      (
        await client.query(
          'SELECT DISTINCT ON(model_catalog_id) model_catalog_id,protocol FROM model_routes ORDER BY model_catalog_id,created_at,id'
        )
      ).rows.map((r) => [r.model_catalog_id, r.protocol])
    );
    const existing = new Set(
      (
        await client.query(
          'SELECT legacy_event_id FROM usage_events WHERE legacy_source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => r.legacy_event_id)
    );
    const columns = [
      ...EVENT_COLUMNS,
      'legacy_source_schema',
      'legacy_event_id',
      'legacy_model_catalog_id',
      'legacy_provider_id',
      'usage_detail'
    ];
    await client.query(
      `DECLARE legacy_usage_cursor NO SCROLL CURSOR FOR SELECT e.*,created_at::text AS created_at FROM ${source}.model_usage_events e ORDER BY id`
    );
    while (true) {
      const batch = (await client.query('FETCH 500 FROM legacy_usage_cursor')).rows;
      if (!batch.length) break;
      const pending = [];
      for (const raw of batch) {
        report.scanned++;
        if (existing.has(raw.id)) {
          report.alreadyMapped++;
          continue;
        }
        const tenant = tenants.get(raw.tenant_id);
        const user = users.get(raw.user_id);
        if (!tenant || !user) throw new Error('用量租户或用户未映射。');
        const model = catalog.get(`models/${raw.model_catalog_id}`) ?? null;
        const provider = catalog.get(`model_providers/${raw.provider_id}`) ?? null;
        if (raw.model_catalog_id && !model) report.historicalModels++;
        if (raw.provider_id && !provider) report.historicalProviders++;
        const values = projectRow(
          raw as Parameters<typeof projectRow>[0],
          tenant,
          user,
          protocols.get(model) ?? 'legacy'
        );
        const row = Object.fromEntries(EVENT_COLUMNS.map((name, index) => [name, values[index]]));
        Object.assign(row, {
          id: newEntityId(),
          model_catalog_id: model,
          provider_id: provider,
          legacy_source_schema: options.sourceSchema,
          legacy_event_id: raw.id,
          legacy_model_catalog_id: raw.model_catalog_id,
          legacy_provider_id: raw.provider_id,
          legacy_metered_usage: raw.metered_usage,
          usage_detail: {
            promptTokens: raw.prompt_tokens,
            completionTokens: raw.completion_tokens,
            totalTokens: raw.total_tokens,
            cacheReadTokens: raw.cached_tokens,
            cacheWriteTokens: raw.cache_creation_tokens,
            implicitCacheHitTokens: raw.implicit_cache_hit_tokens,
            explicitCacheReadTokens: raw.explicit_cache_read_tokens,
            reasoningTokens: raw.reasoning_tokens,
            outputImageTokens: raw.output_image_tokens
          }
        });
        pending.push(row);
      }
      if (pending.length && options.apply) {
        await client.query(
          `INSERT INTO usage_events (${columns.join(',')}) SELECT ${columns.join(',')} FROM jsonb_populate_recordset(NULL::usage_events,$1::jsonb)`,
          [JSON.stringify(pending)]
        );
        report.inserted += pending.length;
      }
    }
    if (!options.apply) {
      await client.query('ROLLBACK');
      return report;
    }
    const mismatch = (
      await client.query(
        `SELECT count(*)::int AS n FROM ${source}.model_usage_events s
      LEFT JOIN usage_events t ON t.legacy_source_schema=$1 AND t.legacy_event_id=s.id
      LEFT JOIN identity_tenant_migration_map tm ON tm.source_schema=$1 AND tm.legacy_tenant_id=s.tenant_id
      LEFT JOIN identity_migration_map um ON um.legacy_user_id=s.user_id
      WHERE t.id IS NULL OR t.tenant_id IS DISTINCT FROM tm.identity_tenant_id OR t.subject_user_id IS DISTINCT FROM um.identity_user_id
      OR t.cost_decimal IS DISTINCT FROM s.cost OR t.currency IS DISTINCT FROM s.cost_currency
      OR t.total_tokens IS DISTINCT FROM s.total_tokens OR t.prompt_tokens IS DISTINCT FROM s.prompt_tokens
      OR t.completion_tokens IS DISTINCT FROM s.completion_tokens OR t.created_at IS DISTINCT FROM s.created_at
      OR t.request_id IS DISTINCT FROM s.request_id OR ${EVENT_COLUMNS.filter((name) =>
        name.startsWith('legacy_')
      )
        .map((name) => `t.${name} IS DISTINCT FROM s.${name.slice(7)}`)
        .join(' OR ')}`,
        [options.sourceSchema]
      )
    ).rows[0].n;
    if (mismatch !== 0) throw new Error('历史用量对账失败。');
    report.reconciled = true;
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
