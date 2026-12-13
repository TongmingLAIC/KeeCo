import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { type SqliteDriverPort } from '@keeco/storage/driver';

export async function applyDataModelBudgetSchema(db: SqliteDriverPort): Promise<void> {
  await db.migrate('data-model-budget', 1, [
    {
      sql: 'CREATE TABLE data_model_admissions(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,operation_id TEXT NOT NULL,kind TEXT NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_budget', [
    { table: 'data_model_admissions', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
}
