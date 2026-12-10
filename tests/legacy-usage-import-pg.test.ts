import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { importLegacyUsage } from '@keeco/usage';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Legacy usage-ledger import rehearsal — WRITTEN by the coding session,
 * EXECUTED ONLY BY ROOT against an exclusive test database.
 *
 * Everything lives in throwaway schemas created for this run and dropped
 * afterwards: the migrated baseline (usage_imp_<hex>), a fake legacy source
 * (usage_src_<hex>), and an isolated rehearsal target (usage_reh_<hex>)
 * cloned from the baseline structure. No shared schema, no co-tenant
 * old-database tables, no public, no TRUNCATE.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-usage-legacy';

const LEGACY_SOURCE_DDL = `CREATE TABLE %S%.model_usage_events (
  id text PRIMARY KEY,
  request_id text NOT NULL,
  user_id text NOT NULL,
  tenant_id text,
  instance_id text,
  team_id text,
  model_catalog_id text,
  model_id text,
  provider_id text,
  status_code integer,
  error_reason text,
  prompt_tokens integer,
  completion_tokens integer,
  total_tokens integer,
  cost_cents numeric,
  cost numeric,
  cost_currency text,
  created_at timestamptz NOT NULL,
  application_id text,
  app_kind text,
  provider text,
  platform_model text,
  upstream_model text,
  operation text,
  streaming boolean,
  cached_tokens integer,
  latency_ms integer,
  idempotency_key text,
  event_status text,
  has_usage boolean,
  attribution_agent_key text,
  implicit_cache_hit_tokens integer,
  explicit_cache_read_tokens integer,
  explicit_cache_create_5m_tokens integer,
  explicit_cache_create_1h_tokens integer,
  client_id text,
  client_kind text,
  client_label text,
  agent_id text,
  agent_name text,
  model_name text,
  client_app text,
  client_version text,
  client_detection text,
  cache_creation_tokens integer,
  reasoning_tokens integer,
  output_image_tokens integer,
  billing_status text,
  billing_error_code text,
  provider_key text,
  caller_type text,
  quota_exempt boolean,
  metered_usage jsonb
)`;

const SOURCE_COLUMNS = `id, request_id, user_id, tenant_id, instance_id, team_id,
  model_catalog_id, model_id, provider_id, status_code, error_reason,
  prompt_tokens, completion_tokens, total_tokens, cost_cents, cost, cost_currency,
  created_at, application_id, app_kind, provider, platform_model, upstream_model,
  operation, streaming, cached_tokens, latency_ms, idempotency_key, event_status,
  has_usage, attribution_agent_key, implicit_cache_hit_tokens,
  explicit_cache_read_tokens, explicit_cache_create_5m_tokens,
  explicit_cache_create_1h_tokens, client_id, client_kind, client_label,
  agent_id, agent_name, model_name, client_app, client_version, client_detection,
  cache_creation_tokens, reasoning_tokens, output_image_tokens, billing_status,
  billing_error_code, provider_key, caller_type, quota_exempt, metered_usage`;

const SOURCE_VALUES = `($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
  $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,
  $41,$42,$43,$44,$45,$46,$47,$48,$49,$50,$51,$52,$53)`;

function eventRow(
  id: string,
  requestId: string,
  userId: string,
  overrides: Record<string, unknown> = {}
): unknown[] {
  const base: Record<string, unknown> = {
    id,
    request_id: requestId,
    user_id: userId,
    tenant_id: 'legacy-tenant',
    instance_id: null,
    team_id: null,
    model_catalog_id: 'mcat_1',
    model_id: 'vendor/model',
    provider_id: 'prov_1',
    status_code: 200,
    error_reason: null,
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    cost_cents: 7,
    cost: 0.07,
    cost_currency: 'CNY',
    created_at: new Date('2026-09-01T00:00:00Z'),
    application_id: null,
    app_kind: null,
    provider: null,
    platform_model: null,
    upstream_model: null,
    operation: 'chat',
    streaming: false,
    cached_tokens: null,
    latency_ms: 123,
    idempotency_key: null,
    event_status: 'finished',
    has_usage: true,
    attribution_agent_key: null,
    implicit_cache_hit_tokens: null,
    explicit_cache_read_tokens: null,
    explicit_cache_create_5m_tokens: null,
    explicit_cache_create_1h_tokens: null,
    client_id: null,
    client_kind: null,
    client_label: null,
    agent_id: null,
    agent_name: null,
    model_name: null,
    client_app: null,
    client_version: null,
    client_detection: null,
    cache_creation_tokens: null,
    reasoning_tokens: null,
    output_image_tokens: null,
    billing_status: null,
    billing_error_code: null,
    provider_key: null,
    caller_type: null,
    quota_exempt: false,
    metered_usage: { input: 10 }
  };
  const merged = { ...base, ...overrides };
  return SOURCE_COLUMNS.split(',').map((column) => {
    const key = column.trim();
    const value = merged[key];
    if (value !== null && typeof value === 'object') return JSON.stringify(value);
    return value ?? null;
  });
}

describePg('legacy usage import rehearsal (PostgreSQL)', () => {
  let schemaName = '';
  let sourceSchema = '';
  let rehearsalSchema = '';
  let admin: Pool;
  let setup: Pool;
  let pool: Pool;
  const cleanup: string[] = [];

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `usage_imp_${randomBytes(5).toString('hex')}`;
    sourceSchema = `usage_src_${randomBytes(5).toString('hex')}`;
    rehearsalSchema = `usage_reh_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    setup = createPool({ ...scoped, maxConnections: 2 }, () => {});
    admin = createPool({ ...fileConfig.database, maxConnections: 2 }, () => {});
    await admin.query(`CREATE SCHEMA ${sourceSchema}`);
    cleanup.push(rehearsalSchema, sourceSchema, schemaName);
    await migrateTestSchema(setup, schemaName);
    pool = createPool(scoped, () => {});

    // Identity world: two mapped users (one migrated, one skipped-duplicate —
    // any mapped row must work), plus a route giving mcat_1 a real protocol.
    await pool.query(
      `INSERT INTO identity_users
         (id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES
         ('usr_a', $1, 'a@example.com', 'A', 'active', '[]', 'hash-a', now(), now()),
         ('usr_b', $1, 'b@example.com', 'B', 'active', '[]', 'hash-b', now(), now())`,
      [TENANT]
    );
    await pool.query(
      `INSERT INTO identity_migration_map
         (legacy_user_id, identity_user_id, email, action, reason)
       VALUES
         ('leg_a', 'usr_a', 'a@example.com', 'migrated', 'pbkdf2-preserved'),
         ('leg_b', 'usr_b', 'b@example.com', 'skipped-duplicate', 'duplicate email')`
    );
    await pool.query(
      `INSERT INTO model_routes
         (id, tenant_id, model_catalog_id, provider_id, upstream_model_id, route_kind, protocol, created_at, updated_at)
       VALUES ('route_1', $1, 'mcat_1', 'prov_1', 'up_1', 'catalog_default', 'openai.chat', now(), now())`,
      [TENANT]
    );

    // Legacy source: two mappable rows (15 + 20 tokens) + one unmapped (100).
    await admin.query(LEGACY_SOURCE_DDL.replace('%S%', sourceSchema));
    const insert = `INSERT INTO ${sourceSchema}.model_usage_events (${SOURCE_COLUMNS})
                    VALUES ${SOURCE_VALUES}`;
    await admin.query(insert, eventRow('evt_1', 'req_1', 'leg_a', { cost: '0.070000123456' }));
    await admin.query(
      insert,
      eventRow('evt_2', 'req_2', 'leg_b', {
        model_catalog_id: 'mcat_unknown',
        status_code: 500,
        error_reason: 'boom',
        prompt_tokens: 20,
        completion_tokens: 0,
        total_tokens: 20,
        cost_cents: null
      })
    );
    await admin.query(
      insert,
      eventRow('evt_3', 'req_3', 'leg_x', {
        prompt_tokens: 100,
        completion_tokens: 0,
        total_tokens: 100
      })
    );
  }, 120_000);

  afterAll(async () => {
    for (const schema of cleanup) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    }
    await pool?.end().catch(() => {});
    await setup?.end().catch(() => {});
    await admin?.end().catch(() => {});
  });

  it('dry-runs against the snapshot and prints a plan digest', async () => {
    const report = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: schemaName,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    expect(report.mode).toBe('dry-run');
    expect(report.rehearsed).toBe(false);
    expect(report.counts).toEqual({
      scanned: 3,
      insertable: 2,
      inserted: 0,
      conflicts: 0,
      skippedUnmapped: 1
    });
    expect(report.tokenSums).toEqual({ source: '135', projected: '35' });
    expect(report.skippedSample).toEqual([
      { id: 'evt_3', reason: 'no identity mapping for legacy user leg_x' }
    ]);
    expect(report.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.verification).toBeNull();
  });

  it('refuses apply without a plan digest and on source drift', async () => {
    await expect(
      importLegacyUsage(pool, {
        sourceSchema,
        targetSchema: schemaName,
        tenantId: TENANT,
        mode: 'apply'
      })
    ).rejects.toMatchObject({ code: 'plan_digest_required' });
    await expect(
      importLegacyUsage(pool, {
        sourceSchema,
        targetSchema: schemaName,
        tenantId: TENANT,
        mode: 'apply',
        planDigest: '0'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'source_drift' });
  });

  it('applies the snapshot, verifies token sums, and converges on re-run', async () => {
    const dryRun = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: schemaName,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    const applied = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: schemaName,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dryRun.planDigest
    });
    expect(applied.counts.inserted).toBe(2);
    expect(applied.counts.conflicts).toBe(0);
    expect(applied.verification).toEqual({ targetTokenSum: '35', reconciled: true });

    const rows = (
      await pool.query<{
        id: string;
        subject_user_id: string;
        protocol: string;
        status: string;
        cost_micros: string;
        cost_decimal: string;
        legacy_user_id: string;
        legacy_metered_usage: { input: number };
      }>(
        `SELECT id, subject_user_id, protocol, status, cost_micros::text, cost_decimal::text, legacy_user_id, legacy_metered_usage
           FROM usage_events WHERE tenant_id = $1 ORDER BY id`,
        [TENANT]
      )
    ).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 'evt_1',
      subject_user_id: 'usr_a',
      protocol: 'openai.chat',
      status: 'succeeded',
      cost_micros: '70000',
      cost_decimal: '0.070000123456',
      legacy_user_id: 'leg_a',
      legacy_metered_usage: { input: 10 }
    });
    expect(rows[1]).toMatchObject({
      id: 'evt_2',
      subject_user_id: 'usr_b',
      protocol: 'legacy',
      status: 'failed'
    });

    const rerun = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: schemaName,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dryRun.planDigest
    });
    // Converged: nothing insertable left, nothing attempted, sums still verify.
    expect(rerun.counts).toMatchObject({ insertable: 0, inserted: 0, conflicts: 0 });
    expect(rerun.verification?.reconciled).toBe(true);
  }, 60_000);

  it('rehearses into an isolated schema cloned from the live structure', async () => {
    const dryRun = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: rehearsalSchema,
      referenceSchema: schemaName,
      tenantId: TENANT,
      mode: 'dry-run'
    });
    expect(dryRun.rehearsed).toBe(true);
    expect(dryRun.counts).toMatchObject({ insertable: 2, conflicts: 0 });

    const applied = await importLegacyUsage(pool, {
      sourceSchema,
      targetSchema: rehearsalSchema,
      referenceSchema: schemaName,
      tenantId: TENANT,
      mode: 'apply',
      planDigest: dryRun.planDigest
    });
    expect(applied.counts.inserted).toBe(2);
    expect(applied.verification?.reconciled).toBe(true);

    const rehearsalCount = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${rehearsalSchema}.usage_events`
    );
    expect(Number(rehearsalCount.rows[0]!.count)).toBe(2);
    // The live schema is untouched by the rehearsal.
    const liveCount = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM usage_events WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(liveCount.rows[0]!.count)).toBe(2);
  }, 60_000);

  it('rejects malformed identifiers instead of interpolating them', async () => {
    await expect(
      importLegacyUsage(pool, {
        sourceSchema: 'public; DROP SCHEMA keeco',
        targetSchema: schemaName,
        tenantId: TENANT
      })
    ).rejects.toThrow('Invalid identifier');
  });
});
