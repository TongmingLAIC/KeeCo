import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';

export function applyPersonalContactsSchema(driver: SqliteDriverPort, initial: string) {
  return driver.migrate('personal_contacts', 1, [{ script: true, sql: initial }]);
}

export async function applyPersonalTodosSchema(
  driver: SqliteDriverPort,
  initial: string,
  details: readonly string[]
) {
  await driver.migrate('personal_todos', 1, [{ script: true, sql: initial }]);
  await migrateLocalOwnerTables(driver, 'personal_todos', [
    { table: 'personal_todos', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await driver.migrate(
    'personal_todos_details',
    1,
    details.map((sql) => ({ sql }))
  );
}
