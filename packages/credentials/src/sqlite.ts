import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import {
  SqlCredentialStore,
  type CredentialCommitChecks,
  type CredentialSecretsSource
} from './sql-store.js';

/** The device host creates the table the store reads and writes. */
export async function openSqliteCredentialStore(
  db: SqliteDriverPort,
  source: CredentialSecretsSource,
  checks?: CredentialCommitChecks
): Promise<SqlCredentialStore> {
  await applyDomainMigrations(db, 'credentials', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE credential_records (
      tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
      sealed_payload TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, scope, record_id))`
        }
      ]
    },
    {
      version: 2,
      statements: [
        { sql: "ALTER TABLE credential_records ADD COLUMN created_at TEXT NOT NULL DEFAULT ''" },
        { sql: 'UPDATE credential_records SET created_at = updated_at' }
      ]
    }
  ]);
  return new SqlCredentialStore(sqliteEngine(db), source, checks);
}
