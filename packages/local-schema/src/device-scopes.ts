import {
  applyDomainMigrations,
  sqliteEngine,
  type SqliteDriverPort,
  type TableDefinition
} from '@keeco/storage/driver';

export async function applyDeviceDataSchema(
  db: SqliteDriverPort,
  tables: {
    scopes: TableDefinition & { name: 'device_scopes' };
    signals: TableDefinition & { name: 'device_signals' };
    cursors: TableDefinition & { name: 'device_signal_cursors' };
    accesses: TableDefinition & { name: 'device_access_log' };
  }
): Promise<void> {
  const create = (...created: TableDefinition[]) =>
    created.flatMap((table) => sqliteEngine(db).createTable(table)).map((sql) => ({ sql }));
  await applyDomainMigrations(db, 'device-scopes', [
    { version: 1, statements: create(tables.scopes) },
    { version: 2, statements: create(tables.signals, tables.cursors, tables.accesses) }
  ]);
}
