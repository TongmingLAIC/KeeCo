import { applyRunLedgerSchema } from '@keeco/local-schema';
import { LocalRunLedger, type LocalRunLedgerOptions } from '@keeco/plugin-platform/portable';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';

export function localRunLedger(
  database: SqliteDriverPort,
  options: Omit<LocalRunLedgerOptions, 'prepare'> = {}
): LocalRunLedger {
  return new LocalRunLedger(sqliteEngine(database), {
    ...options,
    prepare: () => applyRunLedgerSchema(database)
  });
}
