import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { importLegacyModelCatalog } from '@keeco/model-gateway';

/**
 * Isolated PostgreSQL rehearsal for the model four-table copy.
 * Gated on M01B_CODEX_PG=1 so coding sessions never open a database even when
 * .local/test-database.yaml exists. Codex runs this file serially.
 *
 * Schemas are random exclusive names with an ownership marker. The test never
 * uses public, never TRUNCATEs shared tables, and never connects to the old
 * production database.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const runPg = process.env['M01B_CODEX_PG'] === '1' && existsSync(databaseConfig);
const describePg = runPg ? describe : describe.skip;

const CIPHER = 'cipher-fixture-v1-not-a-real-key';
const OWNER = `m01b-rehearsal-${randomBytes(6).toString('hex')}`;

function ident(): string {
  return `m01b_${randomBytes(4).toString('hex')}`;
}

const SOURCE_DDL = `
CREATE TABLE model_providers (
  id text PRIMARY KEY, tenant_id text NOT NULL, provider_key text,
  name text NOT NULL, base_url text NOT NULL, credential_ref text NOT NULL,
  rpm_limit integer, tpm_limit integer, status text NOT NULL,
  owner_user_id text, deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE models (
  id text PRIMARY KEY, tenant_id text NOT NULL, provider_id text NOT NULL,
  owner_user_id text, model_id text NOT NULL, legacy_model_ids text[],
  upstream_model_id text NOT NULL, upstream_model_name text,
  base_model_name text, display_name text NOT NULL, model_vendor text,
  model_types text[], model_features text[], protocol_capabilities jsonb,
  parameter_policy jsonb, model_spec_id text,
  web_search_enabled boolean, context_length bigint, max_output_tokens integer,
  model_source text, price_currency text, input_price_currency text,
  output_price_currency text, cache_price_currency text,
  inference_pricing jsonb, input_price_per_1k numeric,
  output_price_per_1k numeric, cache_price_cents_per_1k numeric,
  implicit_cache_hit_price_per_1k numeric, explicit_cache_read_price_per_1k numeric,
  cache_creation_price_per_1k numeric, reasoning_output_price_per_1k numeric,
  image_output_price_per_1k numeric, status text NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE model_routes (
  id text PRIMARY KEY, tenant_id text NOT NULL, model_catalog_id text NOT NULL,
  provider_id text NOT NULL, upstream_model_id text NOT NULL, priority integer,
  weight integer, compliance_tags text[], protocol_capabilities jsonb,
  parameter_policy jsonb, status text NOT NULL, route_kind text NOT NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE model_grants (
  id text PRIMARY KEY, tenant_id text NOT NULL, model_catalog_id text NOT NULL,
  scope text NOT NULL, subject_id text NOT NULL, status text NOT NULL,
  created_at timestamptz NOT NULL);
CREATE TABLE m01b_ownership (marker text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
`;

const TARGET_DDL = `
CREATE TABLE model_providers (
  id text PRIMARY KEY, tenant_id text NOT NULL, provider_key text NOT NULL,
  name text NOT NULL, base_url text NOT NULL, credential_ref text NOT NULL,
  rpm_limit integer, tpm_limit integer, status text NOT NULL,
  owner_user_id text, deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE models (
  id text PRIMARY KEY, tenant_id text NOT NULL, provider_id text NOT NULL,
  owner_user_id text, model_id text NOT NULL,
  upstream_model_id text NOT NULL, upstream_model_name text, base_model_name text,
  name jsonb NOT NULL CHECK (jsonb_typeof(name)='string'), model_vendor text,
  protocol_capabilities jsonb, web_search_enabled boolean NOT NULL DEFAULT false,
  context_length bigint, max_output_tokens integer, model_source text, pricing jsonb,
  status text NOT NULL, deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE model_routes (
  id text PRIMARY KEY, tenant_id text NOT NULL, model_catalog_id text NOT NULL,
  provider_id text NOT NULL, upstream_model_id text NOT NULL,
  priority integer NOT NULL DEFAULT 100, weight integer NOT NULL DEFAULT 100,
  protocol_capabilities jsonb,
  protocol text NOT NULL DEFAULT 'openai.chat', status text NOT NULL DEFAULT 'enabled',
  route_kind text NOT NULL, deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE model_list_values (
  model_id text NOT NULL REFERENCES models(id) ON DELETE CASCADE, field text NOT NULL,
  position bigint NOT NULL, value text NOT NULL, UNIQUE (model_id, field, position));
CREATE TABLE model_route_compliance_tags (
  route_id text NOT NULL REFERENCES model_routes(id) ON DELETE CASCADE,
  position bigint NOT NULL, tag text NOT NULL, UNIQUE (route_id, position));
CREATE TABLE model_grants (
  id text PRIMARY KEY, tenant_id text NOT NULL, model_catalog_id text NOT NULL,
  scope text NOT NULL, subject_id text NOT NULL, status text NOT NULL DEFAULT 'active',
  deleted boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL);
CREATE UNIQUE INDEX model_providers_active_key_idx
  ON model_providers (tenant_id, provider_key, COALESCE(owner_user_id, '')) WHERE NOT deleted;
CREATE UNIQUE INDEX models_active_tenant_model_idx
  ON models (tenant_id, model_id, COALESCE(owner_user_id, '')) WHERE NOT deleted;
CREATE UNIQUE INDEX model_routes_single_default_idx
  ON model_routes (tenant_id, model_catalog_id) WHERE route_kind = 'catalog_default' AND NOT deleted;
CREATE UNIQUE INDEX model_grants_active_idx
  ON model_grants (tenant_id, model_catalog_id, scope, subject_id) WHERE NOT deleted;
CREATE TABLE m01b_ownership (marker text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
`;

describePg('importLegacyModelCatalog (PostgreSQL isolation rehearsal)', () => {
  let pool: Pool | undefined;
  let source = '';
  let target = '';
  const owned: string[] = [];

  async function dropOwned(schema: string): Promise<void> {
    if (!pool) return;
    const rel = await pool.query('SELECT to_regclass($1) AS rel', [`${schema}.m01b_ownership`]);
    if (rel.rows[0]?.['rel']) {
      const marker = await pool.query(`SELECT marker FROM "${schema}".m01b_ownership`);
      if (marker.rows[0]?.['marker'] !== OWNER) {
        throw new Error(`refusing to drop ${schema}: ownership marker mismatch`);
      }
    }
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }

  afterEach(async () => {
    if (!pool) {
      owned.length = 0;
      source = '';
      target = '';
      return;
    }
    try {
      for (const schema of [...owned]) {
        await dropOwned(schema);
      }
    } finally {
      owned.length = 0;
      source = '';
      target = '';
      await pool.end();
      pool = undefined;
    }
  });

  async function setup(): Promise<{ source: string; target: string; pool: Pool }> {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    pool = createPool(config.database, () => {});
    const sourceName = ident();
    const targetName = ident();
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${sourceName}"`);
      owned.push(sourceName);
      source = sourceName;
      await client.query(`CREATE SCHEMA "${targetName}"`);
      owned.push(targetName);
      target = targetName;
      await client.query(`SET search_path TO "${sourceName}"`);
      await client.query(SOURCE_DDL);
      await client.query(`INSERT INTO m01b_ownership (marker) VALUES ($1)`, [OWNER]);
      await client.query(`SET search_path TO "${targetName}"`);
      await client.query(TARGET_DDL);
      await client.query(`INSERT INTO m01b_ownership (marker) VALUES ($1)`, [OWNER]);
      await client.query(`SET search_path TO "${config.database.schema}"`);
    } finally {
      client.release();
    }
    await pool.query(
      `INSERT INTO "${source}".model_providers
        (id, tenant_id, provider_key, name, base_url, credential_ref, rpm_limit, tpm_limit,
         status, owner_user_id, deleted, created_at, updated_at)
       VALUES ('prov-1', 't1', 'fixture', 'Fixture', 'https://fixture.example.com/v1', $1,
         NULL, NULL, 'active', NULL, false,
         TIMESTAMPTZ '2026-09-19 00:00:00.123456+00',
         TIMESTAMPTZ '2026-09-19 00:00:00.123999+00')`,
      [CIPHER]
    );
    await pool.query(
      `INSERT INTO "${source}".models
        (id, tenant_id, provider_id, owner_user_id, model_id, legacy_model_ids,
         upstream_model_id, display_name, model_types, model_features,
         web_search_enabled, status, deleted, created_at, updated_at,
         price_currency, input_price_per_1k, output_price_per_1k, parameter_policy, model_spec_id,
         inference_pricing)
       VALUES ('model-1', 't1', 'prov-1', NULL, 'fixture-pro', '{fixture-legacy}',
         'fixture-pro-up', 'Fixture Pro', '{}', '{}', false, 'enabled', false,
         TIMESTAMPTZ '2026-09-19 00:00:00.123456+00',
         TIMESTAMPTZ '2026-09-19 00:00:00.123999+00',
         'CNY', 0.001, 0.002, '{"x":1}'::jsonb, 'spec-1',
         '{"unit":1.234567890123456789}'::jsonb)`
    );
    await pool.query(
      `INSERT INTO "${source}".model_routes
        (id, tenant_id, model_catalog_id, provider_id, upstream_model_id, priority,
         weight, compliance_tags, protocol_capabilities, parameter_policy, status, route_kind,
         created_at, updated_at)
       VALUES ('route-1', 't1', 'model-1', 'prov-1', 'fixture-pro-up', 100, 100, '{}',
         '{"anthropic.messages":{},"openai.chat":{}}'::jsonb, '{"y":2}'::jsonb, 'enabled',
         'catalog_default', now(), now())`
    );
    await pool.query(
      `INSERT INTO "${source}".model_grants
        (id, tenant_id, model_catalog_id, scope, subject_id, status, created_at)
       VALUES ('grant-1', 't1', 'model-1', 'tenant', '*', 'enabled', now())`
    );
    return { source, target, pool };
  }

  it('dry-run writes nothing; apply preserves ids and ciphertext; interrupt rolls back; resume is idempotent', async () => {
    const ctx = await setup();
    const dry = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target
    });
    expect(dry.mode).toBe('dry-run');
    expect(dry.counts.written).toEqual({ providers: 0, models: 0, routes: 0, grants: 0 });
    const empty = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM "${ctx.target}".model_providers`
    );
    expect(empty.rows[0]?.['n']).toBe(0);
    expect(JSON.stringify(dry)).not.toContain(CIPHER);

    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER,
        simulateFailureAfter: 'models'
      })
    ).rejects.toThrow(/simulated interrupt/);
    const afterFail = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM "${ctx.target}".model_providers`
    );
    expect(afterFail.rows[0]?.['n']).toBe(0);

    const applied = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target,
      mode: 'apply',
      planDigest: dry.planDigest,
      ownerMarker: OWNER
    });
    expect(applied.counts.verified).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });
    expect(applied.mappedReconcile).toBe(true);
    expect(applied.fullReconcile).toBe(false);
    expect(applied.targetFieldDigests).not.toBeNull();
    const cipher = await ctx.pool.query(
      `SELECT credential_ref FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`
    );
    expect(cipher.rows[0]?.['credential_ref']).toBe(CIPHER);
    const sourceTs = await ctx.pool.query(
      `SELECT
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
         created_at <> updated_at AS distinct_ts
       FROM "${ctx.source}".models WHERE id = 'model-1'`
    );
    expect(sourceTs.rows[0]?.['created_at']).toBe('2026-09-19T00:00:00.123456Z');
    expect(sourceTs.rows[0]?.['updated_at']).toBe('2026-09-19T00:00:00.123999Z');
    expect(sourceTs.rows[0]?.['distinct_ts']).toBe(true);
    const targetTs = await ctx.pool.query(
      `SELECT
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
         created_at <> updated_at AS distinct_ts,
         pricing::text AS pricing_text
       FROM "${ctx.target}".models WHERE id = 'model-1'`
    );
    expect(targetTs.rows[0]?.['created_at']).toBe('2026-09-19T00:00:00.123456Z');
    expect(targetTs.rows[0]?.['updated_at']).toBe('2026-09-19T00:00:00.123999Z');
    expect(targetTs.rows[0]?.['distinct_ts']).toBe(true);
    expect(String(targetTs.rows[0]?.['pricing_text'])).toContain('1.234567890123456789');
    const pricing = await ctx.pool.query(
      `SELECT pricing FROM "${ctx.target}".models WHERE id = 'model-1'`
    );
    expect(pricing.rows[0]?.['pricing']).toMatchObject({
      currency: 'CNY',
      inputPer1k: '0.001',
      outputPer1k: '0.002'
    });
    const protocol = await ctx.pool.query(
      `SELECT protocol FROM "${ctx.target}".model_routes WHERE id = 'route-1'`
    );
    expect(protocol.rows[0]?.['protocol']).toBe('openai.chat');

    const again = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target,
      mode: 'apply',
      planDigest: dry.planDigest,
      ownerMarker: OWNER
    });
    expect(again.counts.written).toEqual({ providers: 0, models: 0, routes: 0, grants: 0 });
    expect(again.counts.verified.grants).toBe(1);
    const grants = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM "${ctx.target}".model_grants`
    );
    expect(grants.rows[0]?.['n']).toBe(1);

    await ctx.pool.query(
      `UPDATE "${ctx.source}".models SET display_name = 'drifted' WHERE id = 'model-1'`
    );
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'source_drift' });
  });

  it('covers 0006 unique indexes, concurrency overwrite refusal, deleted/protocol compare, and completed re-read proof', async () => {
    const ctx = await setup();
    const indexes = await ctx.pool.query(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = $1
          AND indexname IN (
            'model_providers_active_key_idx',
            'models_active_tenant_model_idx',
            'model_routes_single_default_idx',
            'model_grants_active_idx'
          )
        ORDER BY indexname`,
      [ctx.target]
    );
    expect(indexes.rows.map((row) => row['indexname'])).toEqual([
      'model_grants_active_idx',
      'model_providers_active_key_idx',
      'model_routes_single_default_idx',
      'models_active_tenant_model_idx'
    ]);

    await ctx.pool.query(
      `INSERT INTO "${ctx.target}".model_providers
        (id, tenant_id, provider_key, name, base_url, credential_ref, status, deleted, created_at, updated_at)
       VALUES ('prov-extra', 't1', 'fixture', 'Extra occupant', 'https://extra.example.com/v1', $1,
         'active', false, now(), now())`,
      [CIPHER]
    );
    const uniqueDry = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target
    });
    expect(uniqueDry.applyBlocked).toBe(true);
    expect(uniqueDry.rules.some((rule) => rule.code === 'unique_key')).toBe(true);
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: uniqueDry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'unique_key' });
    const extraOnly = await ctx.pool.query(
      `SELECT id, name FROM "${ctx.target}".model_providers ORDER BY id`
    );
    expect(extraOnly.rows).toEqual([{ id: 'prov-extra', name: 'Extra occupant' }]);
    await ctx.pool.query(`DELETE FROM "${ctx.target}".model_providers WHERE id = 'prov-extra'`);

    const dry = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target
    });
    expect(dry.applyBlocked).toBe(false);
    await ctx.pool.query(
      `INSERT INTO "${ctx.target}".model_providers
        (id, tenant_id, provider_key, name, base_url, credential_ref, status, deleted, created_at, updated_at)
       VALUES ('prov-1', 't1', 'fixture', 'concurrent-owner-edit', 'https://fixture.example.com/v1', $1,
         'active', false, now(), now())`,
      [CIPHER]
    );
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    const concurrent = await ctx.pool.query(
      `SELECT name FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`
    );
    expect(concurrent.rows[0]?.['name']).toBe('concurrent-owner-edit');
    const copied = await ctx.pool.query(`SELECT count(*)::int AS n FROM "${ctx.target}".models`);
    expect(copied.rows[0]?.['n']).toBe(0);
    await ctx.pool.query(`DELETE FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`);

    await ctx.pool.query(
      `INSERT INTO "${ctx.target}".model_providers
        (id, tenant_id, provider_key, name, base_url, credential_ref, rpm_limit, tpm_limit,
         status, owner_user_id, deleted, created_at, updated_at)
       VALUES ('prov-1', 't1', 'fixture', 'Fixture', 'https://fixture.example.com/v1', $1,
         NULL, NULL, 'active', NULL, true,
         TIMESTAMPTZ '2026-09-19 00:00:00.123456+00',
         TIMESTAMPTZ '2026-09-19 00:00:00.123999+00')`,
      [CIPHER]
    );
    const deletedDry = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target
    });
    expect(deletedDry.rules.some((rule) => rule.code === 'already_present')).toBe(false);
    expect(deletedDry.rules.some((rule) => rule.code === 'conflict')).toBe(true);
    expect(deletedDry.applyBlocked).toBe(true);
    await ctx.pool.query(`DELETE FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`);

    const applied = await importLegacyModelCatalog(ctx.pool, {
      sourceSchema: ctx.source,
      targetSchema: ctx.target,
      mode: 'apply',
      planDigest: dry.planDigest,
      ownerMarker: OWNER
    });
    expect(applied.counts.verified).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });

    await ctx.pool.query(
      `UPDATE "${ctx.target}".model_routes SET protocol = 'mqtt.raw' WHERE id = 'route-1'`
    );
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    const storedProtocol = await ctx.pool.query(
      `SELECT protocol FROM "${ctx.target}".model_routes WHERE id = 'route-1'`
    );
    expect(storedProtocol.rows[0]?.['protocol']).toBe('mqtt.raw');
    await ctx.pool.query(
      `UPDATE "${ctx.target}".model_routes SET protocol = 'openai.chat' WHERE id = 'route-1'`
    );

    await ctx.pool.query(
      `UPDATE "${ctx.target}".model_providers SET name = 'CORRUPTED' WHERE id = 'prov-1'`
    );
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    const storedName = await ctx.pool.query(
      `SELECT name FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`
    );
    expect(storedName.rows[0]?.['name']).toBe('CORRUPTED');
    await ctx.pool.query(
      `UPDATE "${ctx.target}".model_providers SET name = 'Fixture' WHERE id = 'prov-1'`
    );

    await ctx.pool.query(`DELETE FROM "${ctx.target}".model_providers WHERE id = 'prov-1'`);
    await expect(
      importLegacyModelCatalog(ctx.pool, {
        sourceSchema: ctx.source,
        targetSchema: ctx.target,
        mode: 'apply',
        planDigest: dry.planDigest,
        ownerMarker: OWNER
      })
    ).rejects.toMatchObject({ code: 'verify_failed' });
    const leftover = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM "${ctx.target}".model_providers`
    );
    expect(leftover.rows[0]?.['n']).toBe(0);
  });
});
