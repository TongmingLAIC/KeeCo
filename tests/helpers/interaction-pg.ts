import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { describe } from 'vitest';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';

/**
 * Exclusive-schema PostgreSQL harness for the WP03 interaction suites.
 *
 * migrations/0264_interaction_resources.sql (base tables) and
 * 0265_interaction_annotations_deliveries.sql are applied HERE, by hand, into
 * a throwaway interaction_<hex> schema created for this run and dropped
 * afterwards — the real migration files are the DDL source, so what these
 * tests prove is the exact DDL production will get. Nothing in the shared
 * keeco schema, the co-tenant legacy database or public is touched; no
 * migration bookkeeping rows are written. Skipped entirely unless
 * a dedicated test database config exists. Connection details come from that file.
 */

export const INTERACTION_TEST_DATABASE = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
export const interactionDatabaseConfigured = existsSync(INTERACTION_TEST_DATABASE);

export const describeInteractionPg: typeof describe = (
  interactionDatabaseConfigured ? describe : describe.skip
) as typeof describe;

export interface InteractionPgDatabase {
  readonly schema: string;
  readonly pool: Pool;
  /** A second independent pool on the same schema — the "second control
   * process" for multi-process exclusivity tests, and proof rows are on
   * disk rather than in per-connection state. Tracked for close(). */
  secondPool(): Promise<Pool>;
  close(): Promise<void>;
}

export async function openInteractionPgDatabase(): Promise<InteractionPgDatabase> {
  const fileConfig = await loadConfig(INTERACTION_TEST_DATABASE);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const schema = `interaction_${randomBytes(5).toString('hex')}`;
  const scoped: DatabaseConfig = { ...fileConfig.database, schema, maxConnections: 5 };
  const pools: Pool[] = [];
  // The admin pool only issues schema-qualified DDL on one checked-out client.
  const admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
  try {
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      // Multi-statement migration DDL via the simple query protocol; the
      // files deliberately contain no client-side parameters. Applied in
      // order — 0262's foreign keys reference 0261's tables; 0264's pairing
      // tables reference none of them (node-pairing store, WP10); 0265's
      // session links reference 0261's resources (④-2); 0266's enterprise
      // attach registry references none of them; 0267's
      // enterprise device registry likewise (WP12 step 1 设备).
      for (const file of [
        'migrations/0264_interaction_resources.sql',
        'migrations/0265_interaction_annotations_deliveries.sql',
        'migrations/0267_interaction_node_pairing.sql',
        'migrations/0268_interaction_session_resources.sql',
        'migrations/0269_interaction_enterprise_attach.sql',
        'migrations/0270_interaction_enterprise_devices.sql',
        'migrations/0413_interaction_lease_handback.sql',
        'migrations/0540_interaction_resource_attach_endpoint.sql'
      ]) {
        const ddl = await readFile(resolve(file), 'utf8');
        await client.query(ddl);
      }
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
    secondPool: async () => {
      const second = createPool(scoped, () => {});
      pools.push(second);
      return second;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      for (const opened of pools) await opened.end().catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  };
}
