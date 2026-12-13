import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applyWhiteboardSchema(db: SqliteDriverPort): Promise<void> {
  await db.migrate('whiteboards', 1, [
    {
      sql: `CREATE TABLE whiteboards (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES identity_accounts(id), title TEXT NOT NULL,
    version INTEGER NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL)`
    },
    { sql: 'CREATE INDEX whiteboards_owner ON whiteboards(account_id,updated_at)' }
  ]);
  await migrateLocalOwnerTables(db, 'whiteboards', [
    { table: 'whiteboards', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate('whiteboard-owner-body', 1, [
    {
      sql: "UPDATE whiteboards SET body=json_set(json_remove(body,'$.accountId'),'$.ownerId',owner_id)"
    }
  ]);
}
