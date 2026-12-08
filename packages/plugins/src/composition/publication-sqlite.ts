import { sqliteEngine } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import { SqlCompositionPublicationStore } from './publication.js';

export async function openSqliteCompositionPublicationStore(
  database: SqliteDatabase
): Promise<SqlCompositionPublicationStore> {
  await database.migrate('composition', 1, [
    {
      sql: `CREATE TABLE IF NOT EXISTS plugin_composition_publications (
        publication_id TEXT PRIMARY KEY,
        profile TEXT NOT NULL CHECK(json_valid(profile)),
        created_at TEXT NOT NULL)`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS plugin_composition_artifact_pins (
        publication_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        PRIMARY KEY (publication_id, name))`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS plugin_composition_heads (
        scope TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        publication_id TEXT NOT NULL,
        updated_at TEXT NOT NULL)`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS plugin_composition_owners (
        scope TEXT NOT NULL,
        publication_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        role TEXT NOT NULL,
        fence INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('preparing','active','draining','releasing','released','release_failed')),
        lease_expires_at TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        released_at TEXT,
        PRIMARY KEY (scope, publication_id, owner_id))`
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS plugin_composition_owners_unconfirmed
        ON plugin_composition_owners(scope, state, lease_expires_at, owner_id)`
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS plugin_composition_owners_replacement
        ON plugin_composition_owners(scope, publication_id, role, state, lease_expires_at)`
    }
  ]);
  return new SqlCompositionPublicationStore(sqliteEngine(database));
}
