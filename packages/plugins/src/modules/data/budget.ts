import { newEntityId } from '@keeco/ids';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';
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
