import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { describe } from 'vitest';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';

/** Each suite owns a temporary schema with the published branding migration. */
const P21A_TEST_DATABASE = resolve('.local/test-database.yaml');
export const describeP21a: ReturnType<typeof describe.runIf> = describe.runIf(
  existsSync(P21A_TEST_DATABASE)
);

export interface P21aDatabase {
  readonly schema: string;
  readonly pool: Pool;
  /** A brand-new pool on the same exclusive schema — proves rows are on
   * disk, not in some per-connection state. Tracked for close(). */
  reopen(): Promise<Pool>;
  /** Drop the exclusive schema and end every pool this harness opened. */
  close(): Promise<void>;
}

export async function openP21aDatabase(): Promise<P21aDatabase> {
  const fileConfig = await loadConfig(P21A_TEST_DATABASE);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const schema = `p21a_${randomBytes(5).toString('hex')}`;
  const scoped: DatabaseConfig = { ...fileConfig.database, schema, maxConnections: 5 };
  const pools: Pool[] = [];
  // The admin pool only issues schema-qualified DDL on one checked-out client.
  const admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
  try {
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(await readFile(resolve('migrations/0038_branding_tags.sql'), 'utf8'));
      // 0114 turns the audit ids into UUID v7 text; the current store writes
      // newEntityId() there, and the empty fixture has no aliases to backfill.
      await client.query(
        `ALTER TABLE branding_audit_log ALTER COLUMN id DROP DEFAULT;
         ALTER TABLE branding_audit_log ALTER COLUMN id TYPE text USING id::text;
         ALTER TABLE tags_audit_log ALTER COLUMN id DROP DEFAULT;
         ALTER TABLE tags_audit_log ALTER COLUMN id TYPE text USING id::text;`
      );
    } finally {
      client.release();
    }
  } catch (error) {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    throw error;
  }
  const pool = createPool(scoped, () => {});
  pools.push(pool);
  return {
    schema,
    pool,
    reopen: async () => {
      const reopened = createPool(scoped, () => {});
      pools.push(reopened);
      return reopened;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      for (const opened of pools) await opened.end().catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  };
}

export interface P21aModelRow {
  id: string;
  types?: readonly string[];
  features?: readonly string[];
  deleted?: boolean;
}

/** Minimal in-schema `models` projection (id/model_types/model_features/
 * deleted) — exactly the columns the tag-usage aggregate reads, mirroring
 * migrations/0006_model_catalog.sql: production HAS this table, so the store
 * joins it unconditionally and mounting it here is mandatory for any test
 * that calls list(); `id` carries the per-row identity the legacy count(*)
 * semantics dedupe on. */
export async function createModelsFixture(
  pool: Pool,
  rows: readonly P21aModelRow[]
): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS models (
    id text PRIMARY KEY,
    model_types text[] NOT NULL DEFAULT '{}',
    model_features text[] NOT NULL DEFAULT '{}',
    deleted boolean NOT NULL DEFAULT false
  )`);
  for (const row of rows) {
    await pool.query(
      'INSERT INTO models (id, model_types, model_features, deleted) VALUES ($1, $2, $3, $4)',
      [row.id, [...(row.types ?? [])], [...(row.features ?? [])], row.deleted ?? false]
    );
  }
}

export interface P21aAgentRow {
  id: string;
  tags?: readonly string[];
}

/** Minimal in-schema `agent_catalog` projection (id/tags) — the shape the
 * legacy usage aggregate reads (the legacy table has no deleted column and
 * the legacy fragment filters nothing). This is a TEST FIXTURE for the
 * to_regclass-probed source, not production wiring: E01/agent-platform owns
 * the real relation and has not released it in this repo yet. */
export async function createAgentCatalogFixture(
  pool: Pool,
  rows: readonly P21aAgentRow[]
): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS agent_catalog (
    id text PRIMARY KEY,
    tags text[] NOT NULL DEFAULT '{}'
  )`);
  for (const row of rows) {
    await pool.query('INSERT INTO agent_catalog (id, tags) VALUES ($1, $2)', [
      row.id,
      [...(row.tags ?? [])]
    ]);
  }
}
