import type { StorageEngine } from '@keeco/storage/driver';
import type { PortableCallGate } from './admission-portable.js';
import type { MemoryScopeAccess } from './core-memory-contract.js';
import { CoreMemory } from './core-memory.js';

/**
 * The personal host's CoreMemory. A command replayed from before the local
 * owner migration is matched against the legacy commands that migration kept.
 */
export function localCoreMemory<Actor>(
  engine: StorageEngine,
  authority: (actor: Actor, write: boolean) => Promise<MemoryScopeAccess[]>,
  gate: PortableCallGate
): CoreMemory<Actor> {
  return new CoreMemory(
    engine,
    { scopes: authority },
    gate,
    async (tx, { commandId, recordId, revision }) =>
      (
        await tx.query(
          `SELECT c.scope_id,c.digest FROM memory_owner_legacy_commands c
           JOIN host_owner_legacy_accounts m ON m.account_id=c.scope_id
           JOIN memory_records r ON r.id=c.record_id AND r.scope_id=m.owner_id
           WHERE c.command_id=? AND c.record_id=? AND c.revision=?`,
          [commandId, recordId, revision]
        )
      ).rows.map((row) => ({ scopeId: String(row.scope_id), digest: String(row.digest) }))
  );
}
