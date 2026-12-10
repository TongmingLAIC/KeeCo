import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { SqlSkillPublicationStore } from './publication.js';

/** A SQLite host creates its publication schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSkillPublicationStore(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>
): Promise<SqlSkillPublicationStore> {
  await applyDomainMigrations(db, 'skill-publications', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE skill_publication_revisions(tenant_id TEXT NOT NULL,revision_digest TEXT NOT NULL,facts TEXT NOT NULL,PRIMARY KEY(tenant_id,revision_digest))'
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          script: true,
          sql: `
        CREATE TABLE skill_publication_revision_columns(
          tenant_id TEXT NOT NULL, revision_digest TEXT NOT NULL, skill_id TEXT NOT NULL,
          skill_revision_id TEXT NOT NULL, source_digest TEXT NOT NULL, manifest_digest TEXT NOT NULL,
          entry_content_digest TEXT NOT NULL, PRIMARY KEY(tenant_id,revision_digest));
        INSERT INTO skill_publication_revision_columns
          SELECT tenant_id, revision_digest, json_extract(facts,'$.skillId'), json_extract(facts,'$.revisionId'),
            json_extract(facts,'$.sourceDigest'), json_extract(facts,'$.manifestDigest'),
            json_extract(facts,'$.entryContentDigest')
          FROM skill_publication_revisions;
        DROP TABLE skill_publication_revisions;
        ALTER TABLE skill_publication_revision_columns RENAME TO skill_publication_revisions;
      `
        }
      ],
      rebuild: true
    },
    {
      version: 3,
      statements: [
        {
          sql: `CREATE TABLE skill_publication_revision_times(
          tenant_id TEXT NOT NULL, revision_digest TEXT NOT NULL, skill_id TEXT NOT NULL,
          skill_revision_id TEXT NOT NULL, source_digest TEXT NOT NULL, manifest_digest TEXT NOT NULL,
          entry_content_digest TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY(tenant_id,revision_digest))`
        },
        {
          sql: `INSERT INTO skill_publication_revision_times
          (tenant_id, revision_digest, skill_id, skill_revision_id, source_digest, manifest_digest, entry_content_digest)
          SELECT tenant_id, revision_digest, skill_id, skill_revision_id, source_digest, manifest_digest, entry_content_digest
          FROM skill_publication_revisions`
        },
        { sql: 'DROP TABLE skill_publication_revisions' },
        {
          sql: 'ALTER TABLE skill_publication_revision_times RENAME TO skill_publication_revisions'
        }
      ],
      rebuild: true
    }
  ]);
  return new SqlSkillPublicationStore(sqliteEngine(db));
}
