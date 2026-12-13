import { applyRunLedgerSchema } from '@keeco/local-schema';
import { LocalRunLedger, type LocalRunLedgerOptions } from '@keeco/plugin-platform';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';

export function localRunLedgerOptions(
  database: SqliteDriverPort,
  options: Omit<LocalRunLedgerOptions, 'prepare'> = {}
): LocalRunLedgerOptions {
  return { ...options, prepare: () => applyRunLedgerSchema(database) };
}

export function localRunLedger(
  database: SqliteDriverPort,
  options: Omit<LocalRunLedgerOptions, 'prepare'> = {}
): LocalRunLedger {
  return new LocalRunLedger(sqliteEngine(database), localRunLedgerOptions(database, options));
}
