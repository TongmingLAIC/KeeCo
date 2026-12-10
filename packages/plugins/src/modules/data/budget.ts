import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { defineTable, sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import type { DataInvocation } from './contracts.js';

export const dataModelAdmissionsTable = defineTable({
  name: 'data_model_admissions',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    operation_id: { type: 'text' },
    kind: { type: 'text' }
  }
});

type Limits = { generation: number; embedding: number };

function checkedLimits(limits: Limits): Limits {
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 1 || n > 100))
    throw new Error('data_budget_invalid');
  return { ...limits };
}

/** Conservative count admission complements gateway quota and usage settlement.
 * A reservation is never refunded on uncertain transport outcomes or restart. */
export class DataModelBudget {
  private readonly limits: Limits;
  constructor(
    private readonly engine: StorageEngine,
    limits: Limits = { generation: 12, embedding: 64 }
  ) {
    this.limits = checkedLimits(limits);
  }
  reserve(inv: DataInvocation, kind: 'generation' | 'embedding') {
    return this.engine.coordinate(`data-budget:${inv.subjectId}:${inv.operationId}`, async () => {
      inv.signal.throwIfAborted();
      const row = (
        await this.engine.query(
          'SELECT count(*) AS count FROM data_model_admissions WHERE owner_id=? AND operation_id=? AND kind=?',
          [inv.subjectId, inv.operationId, kind]
        )
      ).rows[0]!;
      if (Number(row['count']) >= this.limits[kind]) throw new Error('data_model_budget_exhausted');
      await this.engine.query(
        'INSERT INTO data_model_admissions (id, owner_id, operation_id, kind) VALUES (?,?,?,?)',
        [newEntityId(), inv.subjectId, inv.operationId, kind]
      );
    });
  }
}

/** A SQLite host creates the admission ledger when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteDataModelBudget(db: SqliteDatabase, limits?: Limits) {
  const checked = checkedLimits(limits ?? { generation: 12, embedding: 64 });
  await db.migrate('data-model-budget', 1, [
    {
      sql: 'CREATE TABLE data_model_admissions(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,operation_id TEXT NOT NULL,kind TEXT NOT NULL)'
    }
  ]);
  await migrateLocalOwnerTables(db, 'data_budget', [
    { table: 'data_model_admissions', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  return new DataModelBudget(sqliteEngine(db), checked);
}
