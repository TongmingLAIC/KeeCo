import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { SqlCredentialStore } from './sql-store.js';

/**
 * Trusted device migration, run once. The backup holds only the original
 * sealed rows; the re-addressed envelopes and the completion receipt commit
 * together.
 */
export async function migrateSqliteCredentialOwner(
  db: Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>,
  store: SqlCredentialStore,
  ownerId: string,
  transform: Parameters<SqlCredentialStore['readdressRecords']>[0]
): Promise<void> {
  await db.migrate('credential-local-owner', 1, [
    { sql: 'CREATE TABLE credential_owner_backup AS SELECT * FROM credential_records' },
    {
      sql: 'CREATE TABLE credential_owner_migration(singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner_id TEXT NOT NULL REFERENCES host_owners(owner_id))'
    }
  ]);
  await db.coordinate('credential-owner-migration', async () => {
    const done = (await db.query('SELECT owner_id FROM credential_owner_migration')).rows[0];
    if (done) {
      if (done['owner_id'] !== ownerId) throw new Error('credential_owner_migration_mismatch');
      return;
    }
    await store.readdressRecords(transform, {
      sql: 'INSERT INTO credential_owner_migration VALUES(1,?)',
      params: [ownerId]
    });
  });
}
