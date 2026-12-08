import type { SqliteDatabase } from '@keeco/storage';

/**
 * The run ledger row a scripted `submitRun` stands for: a session binds only a
 * run that exists in the ledger. The run store's schema must be open.
 */
export async function insertLedgerRun(
  db: SqliteDatabase,
  sessionId: string,
  runId: string,
  at = new Date()
): Promise<void> {
  await db.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
       idempotency_digest, status, input, budget, usage, lease_generation, barrier,
       driver_state, driver_version, created_at, updated_at)
     SELECT ?, tenant_id, workspace_id, 'test', ?, ?, 'queued', '{}', '{}', '{}', 1, '{}',
       '{}', 0, ?, ? FROM sessions WHERE id=?
     ON CONFLICT DO NOTHING`,
    [runId, runId, runId, at.toISOString(), at.toISOString(), sessionId]
  );
}
