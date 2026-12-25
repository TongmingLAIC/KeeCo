import type { ResourceUse } from '@keeco/kernel-api';
import { createTableSql, defineTable, type StorageTransaction } from '@keeco/storage/driver';

/** The objects each successful tool call used, as the plugin that owns its result states them. */
export const callResourcesTable = defineTable({
  name: 'agent_call_resources',
  columns: {
    run_id: { type: 'text' },
    call_id: { type: 'text' },
    ordinal: { type: 'integer' },
    kind: { type: 'text' },
    resource_id: { type: 'text' },
    version: { type: 'text', nullable: true },
    digest: { type: 'text', nullable: true },
    role: { type: 'text' },
    operation: { type: 'text', nullable: true },
    recorded_at: { type: 'timestamp' }
  },
  indexes: [
    { name: 'agent_call_resources_call', columns: ['run_id', 'call_id', 'ordinal'], unique: true }
  ]
});

export const callResourcesSchema = () =>
  createTableSql(callResourcesTable, ({ type }) => (type === 'integer' ? 'INTEGER' : 'TEXT')).map(
    (sql) => ({ sql })
  );

/** What a call used, read from what it was asked and what it returned. */
export type ResourceUses = (tool: string, args: unknown, result: unknown) => readonly ResourceUse[];

/** Runs in the transaction that settles the call as succeeded. */
export async function recordCallResources(
  tx: StorageTransaction,
  uses: ResourceUses,
  call: { runId: string; callId: string; tool: string; args: unknown; result: unknown; at: string }
): Promise<void> {
  let used: readonly ResourceUse[];
  try {
    used = uses(call.tool, call.args, call.result);
  } catch {
    // The receipt must land even when its owner cannot read it.
    return;
  }
  for (const [ordinal, { ref, role, operation }] of used.entries())
    await tx.query(
      `INSERT INTO agent_call_resources
         (run_id, call_id, ordinal, kind, resource_id, version, digest, role, operation, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        call.runId,
        call.callId,
        ordinal,
        ref.kind,
        ref.id,
        ref.version ?? null,
        ref.digest ?? null,
        role,
        operation ?? null,
        call.at
      ],
      'ledger.callResource'
    );
}
