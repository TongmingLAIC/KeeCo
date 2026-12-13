import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import { importProductionModelCatalog } from '../packages/model-gateway/src/catalog/production-import.js';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const run = existsSync('.local/test-database.yaml') ? describe : describe.skip;
run('production model mapping in isolated schemas', () => {
  it('preserves client model names, policy, credentials and price while remapping all authority', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Test database required');
    const suffix = randomBytes(8).toString('hex');
    const schema = `model_target_${suffix}`,
      source = `model_source_${suffix}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const tenantId = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES ($1,'Imported','organization')",
        [tenantId]
      );
      await pool.query('INSERT INTO identity_tenant_migration_map VALUES ($1,$2,$3)', [
        source,
        'old-tenant',
        tenantId
      ]);
      await pool.query(`CREATE SCHEMA ${source};
        CREATE TABLE ${source}.model_providers (LIKE model_providers INCLUDING DEFAULTS);
        CREATE TABLE ${source}.models (LIKE models INCLUDING DEFAULTS);
        ALTER TABLE ${source}.models DROP COLUMN name, ADD COLUMN display_name text NOT NULL,
          ADD legacy_model_ids text[] NOT NULL DEFAULT '{}', ADD model_types text[] NOT NULL DEFAULT '{}',
          ADD model_features text[] NOT NULL DEFAULT '{}';
        ALTER TABLE ${source}.models ADD model_spec_id text, ADD price_currency text, ADD input_price_currency text, ADD output_price_currency text, ADD cache_price_currency text,
          ADD inference_pricing jsonb, ADD input_price_per_1k numeric, ADD output_price_per_1k numeric, ADD cache_price_cents_per_1k numeric,
          ADD implicit_cache_hit_price_per_1k numeric, ADD explicit_cache_read_price_per_1k numeric, ADD cache_creation_price_per_1k numeric,
          ADD reasoning_output_price_per_1k numeric, ADD image_output_price_per_1k numeric;
        CREATE TABLE ${source}.model_routes (LIKE model_routes INCLUDING DEFAULTS);
        ALTER TABLE ${source}.model_routes ADD compliance_tags text[] NOT NULL DEFAULT '{}';
        CREATE TABLE ${source}.model_grants (LIKE model_grants INCLUDING DEFAULTS);
        INSERT INTO ${source}.model_providers(id,tenant_id,provider_key,name,base_url,credential_ref,status,created_at,updated_at)
          VALUES ('old-provider','old-tenant','provider','Provider','https://provider.example.test','sealed-fixture','active',now(),now());
        INSERT INTO ${source}.models(id,tenant_id,provider_id,model_id,legacy_model_ids,model_types,upstream_model_id,display_name,status,price_currency,input_price_per_1k,output_price_per_1k,parameter_policy,model_spec_id,created_at,updated_at)
          VALUES ('old-model','old-tenant','old-provider','unchanged-client-name','{old-client-name}','{chat}','upstream-name','Model','enabled','CNY',0.123456789,0.3,'{"rules":[{"protocol":"openai_chat","drop":["top_p"]}]}','old-spec',now(),now());
        INSERT INTO ${source}.model_routes(id,tenant_id,provider_id,model_catalog_id,upstream_model_id,route_kind,parameter_policy,created_at,updated_at)
          VALUES ('old-route','old-tenant','old-provider','old-model','upstream-name','catalog_default','{"rules":[]}',now(),now());
        INSERT INTO ${source}.model_grants(id,tenant_id,model_catalog_id,scope,subject_id,created_at)
          VALUES ('old-grant','old-tenant','old-model','tenant','old-tenant',now());`);
      expect(await importProductionModelCatalog(pool, { sourceSchema: source })).toMatchObject({
        providers: 1,
        models: 1,
        routes: 1,
        grants: 1
      });
      expect((await pool.query('SELECT count(*)::int n FROM models')).rows[0].n).toBe(0);
      await importProductionModelCatalog(pool, { sourceSchema: source, apply: true });
      const model = (await pool.query('SELECT * FROM models')).rows[0];
      const provider = (await pool.query('SELECT * FROM model_providers')).rows[0];
      const route = (await pool.query('SELECT * FROM model_routes')).rows[0];
      const grant = (await pool.query('SELECT * FROM model_grants')).rows[0];
      expect(
        [model, provider, route, grant].every(
          (row) => isEntityId(row.id) && row.tenant_id === tenantId
        )
      ).toBe(true);
      expect(model).toMatchObject({
        model_id: 'unchanged-client-name',
        name: 'Model',
        provider_id: provider.id,
        legacy_model_spec_id: 'old-spec',
        pricing: { inputPer1k: '0.123456789' }
      });
      expect(model.parameter_policy.rules[0].drop).toEqual(['top_p']);
      expect(
        (
          await pool.query(
            'SELECT field, value FROM model_list_values WHERE model_id=$1 ORDER BY field, position',
            [model.id]
          )
        ).rows
      ).toEqual([
        { field: 'legacy_model_id', value: 'old-client-name' },
        { field: 'model_type', value: 'chat' }
      ]);
      expect(provider.credential_ref).toBe('sealed-fixture');
      expect(route).toMatchObject({ model_catalog_id: model.id, provider_id: provider.id });
      expect(grant).toMatchObject({ model_catalog_id: model.id, subject_id: tenantId });
      await pool.query("UPDATE models SET status='disabled' WHERE id=$1", [model.id]);
      expect(
        await importProductionModelCatalog(pool, { sourceSchema: source, apply: true })
      ).toMatchObject({ models: 0, alreadyMapped: 4 });
      expect((await pool.query('SELECT status FROM models')).rows[0].status).toBe('disabled');
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema},${source} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  });
});
