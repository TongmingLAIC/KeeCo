import { applyDomainMigrations, type SqliteDriverPort } from '@keeco/storage/driver';

export async function applyCreatorSchema(
  db: Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>
): Promise<void> {
  await applyDomainMigrations(db, 'session-creations', [
    {
      version: 1,
      statements: [
        {
          script: true,
          sql: `CREATE TABLE session_creations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,request_key TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),created_at TEXT NOT NULL,UNIQUE(tenant_id,owner_user_id,session_id,request_key));
      CREATE TABLE session_creation_tests(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,session_id TEXT NOT NULL,operation_key TEXT NOT NULL,request_digest TEXT NOT NULL,evidence TEXT,UNIQUE(tenant_id,owner_user_id,session_id,operation_key));`
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          // Existing rows take the instants their bodies record; tests recorded none before.
          script: true,
          sql: `ALTER TABLE session_creations ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
      UPDATE session_creations SET updated_at=COALESCE(json_extract(body,'$.updatedAt'),created_at);
      ALTER TABLE session_creation_tests ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE session_creation_tests ADD COLUMN completed_at TEXT;
      UPDATE session_creation_tests SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
      UPDATE session_creation_tests SET completed_at=created_at WHERE evidence IS NOT NULL;`
        }
      ]
    }
  ]);
}
