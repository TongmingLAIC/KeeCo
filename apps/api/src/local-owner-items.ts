import { createHash } from 'node:crypto';
import { OwnerItems } from '@keeco/execution-plane';
import { sqliteEngine, SqliteOwnerError, type SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';

const originalTable =
  'CREATE TABLE owner_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, outcome TEXT, state TEXT NOT NULL, next_actor TEXT NOT NULL, counterpart_contact_id TEXT, review_at TEXT, due_at TEXT, trust TEXT NOT NULL, created_by TEXT NOT NULL, dedupe_key TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT)';
const originalIndexesAndTables = [
  {
    sql: 'CREATE INDEX owner_items_owner_state_idx ON owner_items (tenant_id, owner_id, state, id)'
  },
  {
    sql: 'CREATE INDEX owner_items_owner_dedupe_idx ON owner_items (tenant_id, owner_id, dedupe_key)'
  },
  {
    sql: 'CREATE TABLE owner_item_events (item_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, run_id TEXT, detail TEXT NOT NULL, UNIQUE (item_id, seq))'
  },
  {
    sql: 'CREATE TABLE owner_item_links (item_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, role TEXT NOT NULL, UNIQUE (item_id, target_kind, target_id, role))'
  }
];
const original = [{ sql: originalTable }, ...originalIndexesAndTables];
const withIgnored = [
  { sql: originalTable.replace('revision INTEGER', 'ignored INTEGER NOT NULL, revision INTEGER') },
  ...originalIndexesAndTables
];
const checksum = (statements: typeof original) =>
  createHash('sha256').update(JSON.stringify(statements)).digest('hex');

/** The desktop host's item ledger on its own database. */
export async function openLocalOwnerItems(db: SqliteDatabase, now?: () => Date) {
  const domain = 'owner-items';
  // Both v1 shapes exist on disk. Their original checksums also determine the v2 step on reopen.
  const versionOne = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
      domain
    ])
  ).rows[0];
  const hasIgnored = versionOne?.checksum === checksum(withIgnored);
  if (versionOne && !hasIgnored && versionOne.checksum !== checksum(original))
    throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');
  await applyDomainMigrations(db, domain, [
    { version: 1, statements: hasIgnored ? withIgnored : original },
    {
      version: 2,
      statements: hasIgnored
        ? []
        : [{ sql: 'ALTER TABLE owner_items ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0' }]
    },
    {
      version: 3,
      statements: [
        { sql: 'ALTER TABLE owner_items ADD COLUMN reminded_at TEXT' },
        { sql: 'ALTER TABLE owner_items ADD COLUMN remind_reason TEXT' }
      ]
    }
  ]);
  return new OwnerItems(sqliteEngine(db), now);
}
