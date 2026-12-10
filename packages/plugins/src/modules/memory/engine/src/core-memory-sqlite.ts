import type { SqliteDatabase } from '@keeco/storage';
import { CallGate } from './admission.js';
import type { MemoryScopeAccess } from './core-memory-contract.js';
import { openSqliteCoreMemory as openPortable } from './core-memory-sqlite-owner.js';

/** Node composition supplies ALS admission; the schema and store are shared with portable hosts. */
export function openSqliteCoreMemory<Actor>(
  db: SqliteDatabase,
  authority: (actor: Actor, write: boolean) => Promise<MemoryScopeAccess[]>
) {
  return openPortable(db, authority, new CallGate());
}
