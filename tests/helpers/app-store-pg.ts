import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '@keeco/config';
import { createPool, postgresCommitFence, postgresEngine } from '@keeco/storage';
import {
  ExternalPublicationStore,
  SqlAppStoreCatalog,
  SqlAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { boundedTestDatabase, dropTestSchema } from './bounded-test-database.js';
export function pgAppStoreInstallations(pool: import('pg').Pool, options?: { now?: () => Date }) {
  return new SqlAppStoreInstallations(postgresEngine(pool), {
    ...options,
    fence: postgresCommitFence(pool)
  });
}
export function pgExternalPublicationStore(pool: import('pg').Pool) {
  return new ExternalPublicationStore(postgresEngine(pool), postgresCommitFence(pool));
}
export async function isolatedAppStorePg(
  beforeCutover?: (pool: import('pg').Pool) => Promise<void>
) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Real isolated PostgreSQL required');
  const schema = `app_store_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase({ ...config.database, maxConnections: 2 }, schema);
  const pool = createPool(database, () => {});
  const peer = createPool(database, () => {});
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(await readFile('migrations/0356_app_store.sql', 'utf8'));
    await pool.query(await readFile('migrations/0357_app_store_admission.sql', 'utf8'));
    await pool.query(await readFile('migrations/0359_app_store_sources.sql', 'utf8'));
    await pool.query(await readFile('migrations/0370_app_store_legacy_inventory.sql', 'utf8'));
    await pool.query(await readFile('migrations/0374_app_store_os_kind.sql', 'utf8'));
    await pool.query(
      await readFile('migrations/0380_app_store_installation_instances.sql', 'utf8')
    );
    for (const name of [
      '0363_app_store_external_publication',
      '0376_external_app_data',
      '0377_app_store_credential_references',
      '0379_app_store_credential_identity'
    ]) {
      await pool.query(await readFile(`migrations/${name}.sql`, 'utf8'));
    }
    await beforeCutover?.(pool);
    await pool.query(await readFile('migrations/0410_plugin_resources.sql', 'utf8'));
    let now = new Date('2026-10-31T08:00:00Z');
    const options = { now: () => now };
    return {
      pool,
      peer,
      options,
      catalog: new SqlAppStoreCatalog(postgresEngine(pool)),
      store: pgAppStoreInstallations(pool, options),
      setNow(value: Date) {
        now = value;
      },
      async close() {
        await peer.end();
        try {
          await dropTestSchema(pool, schema);
          const remaining = await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [
            schema
          ]);
          if (remaining.rowCount !== 0)
            throw new Error('Private App Store test schema was not cleaned');
        } finally {
          await pool.end();
        }
      }
    };
  } catch (error) {
    await peer.end();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
    throw error;
  }
}
