import { pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeAll, afterAll, expect } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { modelSourceContract } from './helpers/app-store-model-source.js';
import { SqlModelCatalogStore } from '@keeco/model-gateway';
const schema = `store_model_${randomBytes(6).toString('hex')}`;
let pool: Pool;
beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Real isolated PostgreSQL required');
  pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  await migrate(pool, resolve('migrations'), schema);
}, 60000);
afterAll(async () => {
  if (pool) {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
modelSourceContract(async () => ({
  store: new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
    preferences: { owner: 'account' }
  }),
  catalog: new SqlAppStoreCatalog(postgresEngine(pool)),
  installations: pgAppStoreInstallations(pool),
  async failWrite(on) {
    await pool.query('DROP TRIGGER IF EXISTS fail_model_source_write ON model_source_evidence');
    if (on) {
      await pool.query(
        "CREATE OR REPLACE FUNCTION fail_model_source_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='route' THEN RAISE EXCEPTION 'isolated_source_failure'; END IF; RETURN NEW; END $$"
      );
      await pool.query(
        'CREATE TRIGGER fail_model_source_write BEFORE INSERT ON model_source_evidence FOR EACH ROW EXECUTE FUNCTION fail_model_source_write()'
      );
    }
  },
  async failPublication(on) {
    await pool.query(
      'DROP TRIGGER IF EXISTS fail_model_publication ON plugin_resource_publication_admissions'
    );
    if (on) {
      await pool.query(
        "CREATE OR REPLACE FUNCTION fail_model_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated_publication_failure'; END $$"
      );
      await pool.query(
        'CREATE TRIGGER fail_model_publication BEFORE INSERT ON plugin_resource_publication_admissions FOR EACH ROW EXECUTE FUNCTION fail_model_publication()'
      );
    }
  },
  async immutable() {
    for (const table of ['model_source_evidence', 'model_descriptor_revisions']) {
      await expect(pool.query(`UPDATE ${table} SET body=body`)).rejects.toThrow();
      await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow();
    }
  },
  async close() {}
}));
