import type { SqliteDriverPort } from '@keeco/storage/driver';

/**
 * Structural view of the single SQLite owner (`@keeco/storage` SqliteDatabase).
 * Declared locally so the identity package carries no dependency edge to the
 * storage package: the local composition root passes its real owner instance,
 * which satisfies this interface structurally — the same object, one owner,
 * one command queue (interfaces.md §0/§2). The full portable contract —
 * including close/beforeClose lifecycle, for hosts that supply their own
 * SQLite binding (E 批 mobile/restricted-device drivers) — is
 * `SqliteDriverPort` in @keeco/storage driver.ts; this interface is its
 * domain-consumer subset.
 */
export interface SqliteOwnerStatement {
  sql: string;
  params?: readonly (string | number | null | Uint8Array)[];
  expectRows?: number;
  script?: boolean;
}
export interface SqliteOwnerResult {
  rows: Record<string, string | number | null | Uint8Array>[];
  changes: number;
}
export interface SqliteOwnerDatabase {
  readonly path: string;
  query(
    sql: string,
    params?: readonly (string | number | null | Uint8Array)[]
  ): Promise<SqliteOwnerResult>;
  transaction(statements: readonly SqliteOwnerStatement[]): Promise<SqliteOwnerResult[]>;
  transact: SqliteDriverPort['transact'];
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  migrate(
    domain: string,
    version: number,
    statements: readonly SqliteOwnerStatement[]
  ): Promise<void>;
}

export function isUniqueViolation(error: unknown, table: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('UNIQUE constraint failed') &&
    error.message.includes(table)
  );
}
