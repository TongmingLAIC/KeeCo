import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { PgLegacyImportStore, insertModelLists, insertRouteTags } from './legacy-import-pg.js';
import { buildLegacyImportPlan } from './legacy-import-plan.js';
import { asJsonValue, stringifyJsonLossless } from './legacy-import-values.js';

/** Preserve the legacy catalog's identifiers visible to clients, while
 * assigning backend entity IDs through durable UUID v7 migration mappings.
 * Existing mapped objects are never overwritten on a rerun. Credentials
 * remain sealed with the original separately managed production master key.
 */
export async function importProductionModelCatalog(
  pool: Pool,
  options: { sourceSchema: string; apply?: boolean }
) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.sourceSchema))
    throw new Error('Invalid source schema');
  const snapshot = await new PgLegacyImportStore(pool).captureSnapshot(options.sourceSchema);
  const client = await pool.connect();
  const report = {
    providers: 0,
    models: 0,
    routes: 0,
    grants: 0,
    alreadyMapped: 0,
    apply: options.apply ?? false
  };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const targetSchema = (await client.query('SELECT current_schema() AS schema')).rows[0].schema;
    if (targetSchema === options.sourceSchema) throw new Error('Source and target must differ');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('production-model-import'))"
    );
    const plan = buildLegacyImportPlan(
      snapshot,
      { providers: new Map(), models: new Map(), routes: new Map(), grants: new Map() },
      targetSchema
    );
    if (plan.applyBlocked) throw new Error('Legacy catalog references or values are inconsistent');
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
        await client.query(
          'SELECT m.legacy_user_id,u.id,u.tenant_id FROM identity_migration_map m JOIN identity_users u ON u.id=m.identity_user_id'
        )
      ).rows.map((r) => [r.legacy_user_id, r])
    );
    const teams = new Map(
      (
        await client.query(
          'SELECT m.legacy_team_id,t.id,t.tenant_id FROM identity_team_migration_map m JOIN teams t ON t.id=m.team_id WHERE m.source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [r.legacy_team_id, r])
    );
    const tenant = (id: unknown): string => {
      if (id === '') return '';
      const mapped = tenants.get(id);
      if (!mapped) throw new Error('Unmapped model tenant');
      return mapped;
    };
    const owner = (id: unknown, tenantId: string): string | null => {
      if (id === null || id === undefined || id === '') return null;
      const user = users.get(id);
      if (!user || user.tenant_id !== tenantId) throw new Error('Unmapped or foreign model owner');
      return user.id;
    };
    const groups = [
      {
        key: 'providers',
        table: 'model_providers',
        rows: plan.selected.providers,
        source: snapshot.providers
      },
      { key: 'models', table: 'models', rows: plan.selected.models, source: snapshot.models },
      { key: 'routes', table: 'model_routes', rows: plan.selected.routes, source: snapshot.routes },
      { key: 'grants', table: 'model_grants', rows: plan.selected.grants, source: snapshot.grants }
    ] as const;
    const ids = new Map<string, string>();
    const previous = new Set<string>();
    for (const group of groups)
      for (const row of group.rows) {
        const key = `${group.table}/${row.id}`;
        const mapping = (
          await client.query(
            'SELECT target_id FROM model_catalog_migration_map WHERE source_schema=$1 AND source_table=$2 AND source_id=$3',
            [options.sourceSchema, group.table, row.id]
          )
        ).rows[0];
        if (mapping) {
          ids.set(key, mapping.target_id);
          previous.add(key);
        } else {
          const id = newEntityId();
          ids.set(key, id);
          await client.query('INSERT INTO model_catalog_migration_map VALUES ($1,$2,$3,$4)', [
            options.sourceSchema,
            group.table,
            row.id,
            id
          ]);
        }
      }
    const reference = (table: string, id: unknown): string => {
      const mapped = ids.get(`${table}/${String(id)}`);
      if (!mapped) throw new Error('Unmapped model reference');
      return mapped;
    };
    const jsonFields = new Set(['pricing', 'protocol_capabilities', 'parameter_policy']);
    for (const group of groups)
      for (const row of group.rows) {
        const key = `${group.table}/${row.id}`;
        const id = reference(group.table, row.id);
        if (previous.has(key)) {
          if (!(await client.query(`SELECT 1 FROM ${group.table} WHERE id=$1`, [id])).rowCount)
            throw new Error('Mapped model row missing');
          report.alreadyMapped++;
          continue;
        }
        const value: Record<string, unknown> = { ...row, id, tenant_id: tenant(row.tenant_id) };
        if ('owner_user_id' in row)
          value.owner_user_id = owner(row.owner_user_id, String(value.tenant_id));
        if ('provider_id' in row) value.provider_id = reference('model_providers', row.provider_id);
        if ('model_catalog_id' in row)
          value.model_catalog_id = reference('models', row.model_catalog_id);
        const original = group.source.find((source) => source.id === row.id)!;
        if (group.key === 'models' || group.key === 'routes')
          value.parameter_policy = asJsonValue(
            original.parameter_policy,
            `${group.table}.parameter_policy`
          );
        if (group.key === 'models') {
          value.legacy_model_spec_id = original.model_spec_id ?? null;
          value.name = JSON.stringify(value.display_name);
          delete value.display_name;
          delete value.legacy_model_ids;
          delete value.model_types;
          delete value.model_features;
        }
        if (group.key === 'routes') delete value.compliance_tags;
        if (group.key === 'grants') {
          const grant = row as (typeof plan.selected.grants)[number];
          if (grant.scope === 'tenant') value.subject_id = tenant(grant.subject_id);
          else if (grant.scope === 'user')
            value.subject_id = owner(grant.subject_id, String(value.tenant_id));
          else if (grant.scope === 'team') {
            const team = teams.get(grant.subject_id);
            if (!team || team.tenant_id !== value.tenant_id) throw new Error('Unmapped grant team');
            value.subject_id = team.id;
          } else throw new Error('Unknown grant scope');
          if (
            value.subject_id === null ||
            (grant.scope === 'tenant' && value.subject_id !== value.tenant_id)
          )
            throw new Error('Invalid model grant subject');
        }
        const columns = Object.keys(value);
        await client.query(
          `INSERT INTO ${group.table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
          columns.map((column) =>
            jsonFields.has(column) && value[column] != null
              ? stringifyJsonLossless(value[column], column)
              : value[column]
          )
        );
        if (group.key === 'models')
          await insertModelLists(client, 'model_list_values', {
            ...(row as (typeof plan.selected.models)[number]),
            id
          });
        if (group.key === 'routes')
          await insertRouteTags(client, 'model_route_compliance_tags', {
            ...(row as (typeof plan.selected.routes)[number]),
            id
          });
        report[group.key]++;
      }
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
