import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { describe } from 'vitest';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { boundedTestDatabase, dropTestSchema, migrateTestSchema } from './bounded-test-database.js';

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
  const scoped: DatabaseConfig = boundedTestDatabase(
    { ...fileConfig.database, maxConnections: 5 },
    schema
  );
  const pools: Pool[] = [];
  const admin = createPool(scoped, () => {});
  try {
    await migrateTestSchema(admin, schema);
  } catch (error) {
    await dropTestSchema(admin, schema).finally(() => admin.end());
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
      try {
        await dropTestSchema(admin, schema);
      } finally {
        await Promise.all(pools.map((opened) => opened.end().catch(() => undefined)));
        await admin.end();
      }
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
