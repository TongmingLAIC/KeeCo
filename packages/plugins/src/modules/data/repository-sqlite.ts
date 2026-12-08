import { initializeDataChunkSchema } from './owner-schema.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { dataGenerationColumnsMigration, dataGenerationPartsMigration } from './generations.js';
import { SqlDataRepository } from './repository-sql.js';

export { selectDataGraphSources } from './generation-sources.js';

/** A SQLite host creates the data schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteDataRepository(db: SqliteDatabase): Promise<SqlDataRepository> {
  // Coordinate the version read as well as both migrations: two openers must
  // not observe v0 then attempt a v1 migration after the other has reached v2.
  await db.coordinate('unified-data:initialize', async () => {
    const current = Number(
      (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', ['unified-data']))
        .rows[0]?.version ?? 0
    );
    if (current < 2)
      await db.migrate('unified-data', 1, [
        {
          sql: 'CREATE TABLE data_generations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,source_key TEXT NOT NULL,representation TEXT NOT NULL)'
        },
        {
          sql: 'CREATE TABLE data_heads(account_id TEXT NOT NULL,source_key TEXT NOT NULL,generation_id TEXT NOT NULL,PRIMARY KEY(account_id,source_key))'
        }
      ]);
    await db.migrate('unified-data', 2, dataGenerationPartsMigration);
    await db.migrate('data-session-sources', 1, [
      {
        sql: 'CREATE TABLE data_session_sources(account_id TEXT NOT NULL,session_id TEXT NOT NULL,source_key TEXT NOT NULL,PRIMARY KEY(account_id,session_id,source_key))'
      }
    ]);
  });
  await initializeDataChunkSchema(db);
  await migrateLocalOwnerTables(db, 'data_repository', [
    {
      table: 'data_generations',
      legacyColumn: 'account_id',
      ownerColumn: 'owner_id',
      preserveChildren: ['data_generation_content', 'data_generation_rows', 'data_chunk_vectors']
    },
    { table: 'data_heads', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'data_session_sources', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate('data-generation-columns', 1, dataGenerationColumnsMigration);
  return new SqlDataRepository(sqliteEngine(db));
}
