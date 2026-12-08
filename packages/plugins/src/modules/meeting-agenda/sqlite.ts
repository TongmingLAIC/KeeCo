import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { createAgendaStore } from './sql-store.js';
import type { AgendaStore } from './store.js';

/** A SQLite host creates its agenda schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAgendaStore(db: SqliteDriverPort): Promise<AgendaStore> {
  await applyDomainMigrations(db, 'meeting-agenda', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE meeting_agenda_sources (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES identity_accounts(id), body TEXT NOT NULL,
      UNIQUE(account_id,id))`
        },
        {
          sql: `CREATE TABLE meeting_agenda_events (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, source_id TEXT NOT NULL,
      external_id TEXT NOT NULL, body TEXT NOT NULL,
      FOREIGN KEY(account_id,source_id) REFERENCES meeting_agenda_sources(account_id,id),
      UNIQUE(account_id,source_id,external_id))`
        },
        { sql: 'CREATE INDEX meeting_agenda_events_account ON meeting_agenda_events(account_id)' }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: `CREATE TABLE meeting_agenda_projects (
    account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id), project_id TEXT NOT NULL UNIQUE)`
        }
      ]
    }
  ]);
  await migrateLocalOwnerTables(db, 'meeting_agenda', [
    { table: 'meeting_agenda_sources', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'meeting_agenda_events', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
    { table: 'meeting_agenda_projects', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  return createAgendaStore(sqliteEngine(db), { personalCalendar: true });
}
