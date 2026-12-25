import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { applyDomainMigrations, type SqliteDriverPort } from '@keeco/storage/driver';

export function applyPersonalContactsSchema(driver: SqliteDriverPort, initial: string) {
  return driver.migrate('personal_contacts', 1, [{ script: true, sql: initial }]);
}

export async function applyPersonalTodosSchema(
  driver: SqliteDriverPort,
  initial: string,
  details: readonly string[],
  ...later: readonly (readonly string[])[]
) {
  await driver.migrate('personal_todos', 1, [{ script: true, sql: initial }]);
  await migrateLocalOwnerTables(driver, 'personal_todos', [
    { table: 'personal_todos', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  const step = (version: number, statements: readonly string[]) => ({
    version,
    statements: statements.map((sql) => ({ sql }))
  });
  await applyDomainMigrations(driver, 'personal_todos_details', [
    step(1, details),
    ...later.map((statements, index) => step(index + 2, statements))
  ]);
}
