import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { SqlModelPublicationRevisionStore } from './revisions.js';

/** A SQLite host creates the revision table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteModelPublicationRevisionStore(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>
): Promise<SqlModelPublicationRevisionStore> {
  await db.migrate('model-publication-revisions', 1, [
    {
      sql: `CREATE TABLE IF NOT EXISTS model_publication_revisions (
          tenant_id TEXT NOT NULL,
          revision_digest TEXT NOT NULL,
          catalog_id TEXT NOT NULL,
          snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
          PRIMARY KEY(tenant_id,revision_digest)
        )`
    }
  ]);
  await db.migrate('model-publication-revision-created-at', 1, [
    {
      sql: "ALTER TABLE model_publication_revisions ADD COLUMN created_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"
    },
    {
      sql: "UPDATE model_publication_revisions SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    }
  ]);
  return new SqlModelPublicationRevisionStore(sqliteEngine(db));
}
