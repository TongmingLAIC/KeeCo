import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, SqliteDatabase } from '@keeco/storage';
import { openSqliteAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { applicationCatalogSqliteSchema } from '../packages/plugin-platform/src/resources/application-catalog-schema.js';
import { applicationManifestSqliteSchema } from '../packages/plugin-platform/src/resources/application-manifest-schema.js';
import { appStoreCatalogSchema } from '../packages/plugin-platform/src/resources/sqlite-schema.js';
import { sourceSchema } from '../packages/plugin-platform/src/resources/sources.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

for (const engine of ['sqlite', 'postgresql'] as const) {
  it.skipIf(engine === 'postgresql' && !existsSync('.local/test-database.yaml'))(
    `retires the shipped HTTP resource and respects the historical catalog on ${engine}`,
    async () => {
      let query: (sql: string, params?: string[]) => Promise<{ rows: Record<string, unknown>[] }>;
      let upgrade: () => Promise<void>;
      let close: () => Promise<void>;
      if (engine === 'sqlite') {
        const root = await mkdtemp(join(tmpdir(), 'keeco-http-withdraw-'));
        const db = await SqliteDatabase.open(join(root, 'catalog.sqlite'));
        query = (sql, params) => db.query(sql, params);
        close = async () => {
          await db.close();
          await rm(root, { recursive: true, force: true });
        };
        await db.migrate('application-catalog', 1, applicationCatalogSqliteSchema);
        await db.migrate('application-catalog', 2, applicationManifestSqliteSchema);
        await db.migrate('app-store-catalog', 1, appStoreCatalogSchema);
        await db.migrate('app-store-sources', 1, sourceSchema);
        upgrade = async () => {
          await openSqliteAppStoreCatalog(db);
        };
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        const schema = 'withdraw_' + newEntityId().replaceAll('-', '');
        const pool = createPool(boundedTestDatabase(config.database!, schema), () => {});
        close = async () => {
          try {
            await dropTestSchema(pool, schema);
          } finally {
            await pool.end();
          }
        };
        query = (sql, params) => {
          let n = 0;
          return pool.query(
            sql.replace(/\?/g, () => '$' + ++n),
            params
          );
        };
        await pool.query(`CREATE SCHEMA "${schema}"`);
        for (const migration of [
          '0356_app_store',
          '0359_app_store_sources',
          '0395_application_catalog',
          '0397_application_manifest'
        ]) {
          await pool.query(await readFile(`migrations/${migration}.sql`, 'utf8'));
        }
        upgrade = async () => {
          await pool.query(await readFile('migrations/0407_retire_http_application.sql', 'utf8'));
        };
      }
      try {
        const owner = newEntityId(),
          now = new Date().toISOString();
        const ids = [];
        for (const [key, identity] of [
          ['keeco.http-service', 'keeco.native-descriptions'],
          ['example.http-service', 'another-publisher']
        ] as const) {
          const app = newEntityId(),
            version = newEntityId(),
            item = newEntityId(),
            legacyVersion = newEntityId();
          await query(
            "INSERT INTO applications (id,owner_kind,owner_id,app_key,kind,meta_json,visibility,created_at) VALUES (?,'local-owner',?,?,'external','{}','owner',?)",
            [app, owner, key, now]
          );
          await query(
            "INSERT INTO application_versions (id,app_id,version_label,artifact_digest,definition_json,app_yaml,created_at,published_at) VALUES (?,?,'1','digest','{}','old manifest',?,?)",
            [version, app, now, now]
          );
          await query('INSERT INTO application_heads VALUES (?,?,1)', [app, version]);
          await query(
            "INSERT INTO store_items VALUES (?,'local-owner',?,'external-app','HTTP 服务','','Publisher','owner',?)",
            [item, owner, now]
          );
          await query("INSERT INTO store_versions VALUES (?,?,'1','digest','{}',?,?,NULL)", [
            legacyVersion,
            item,
            now,
            now
          ]);
          await query('INSERT INTO store_item_heads VALUES (?,?,1)', [item, legacyVersion]);
          await query(
            "INSERT INTO store_source_items VALUES ('local-owner',?,?,'http-service',?)",
            [owner, identity, item]
          );
          ids.push({ app, version, item, legacyVersion });
        }
        await upgrade();
        await upgrade();
        for (const [index, { app, version, item, legacyVersion }] of ids.entries()) {
          for (const [heads, versions, idKey, id, release] of [
            ['application_heads', 'application_versions', 'app_id', app, version],
            [
              engine === 'sqlite' ? 'plugin_resource_item_heads' : 'store_item_heads',
              engine === 'sqlite' ? 'plugin_resource_versions' : 'store_versions',
              'item_id',
              item,
              legacyVersion
            ]
          ] as const) {
            const retired = index === 0;
            expect(
              (await query(`SELECT version_id,revision FROM ${heads} WHERE ${idKey}=?`, [id])).rows
            ).toEqual([{ version_id: retired ? null : release, revision: retired ? 2 : 1 }]);
            expect(
              (
                await query(`SELECT artifact_digest,revoked_at FROM ${versions} WHERE id=?`, [
                  release
                ])
              ).rows
            ).toEqual([
              { artifact_digest: 'digest', revoked_at: retired ? expect.any(String) : null }
            ]);
          }
        }
      } finally {
        await close();
      }
    }
  );
}
