import type { Pool } from 'pg';
import type { AgentPlatformStore } from '@keeco/agent-platform';
import { DEBUG_SNAPSHOT_ADMISSION_WINDOW_MS } from '@keeco/execution-plane';

/**
 * T8 快照清理: debug snapshots past the new-admission window that nothing
 * durable references. The retention predicate is deliberately conservative —
 * a snapshot survives while ANY of these name it:
 *
 *  - a session input's sealed authority ceiling (the append-only audit /
 *    recovery trail — recorded at admission accept, before the run exists,
 *    so it also covers the run's whole execution lease);
 *  - a run's sealed binding (the direct execution-lease evidence, terminal
 *    runs included: their sealed binding is historical evidence).
 *
 * Only snapshots nothing names are purgeable. There is no harmful race with
 * a racing admission: candidates are already older than the admission
 * window, and a fresh submission referencing them is refused by the window
 * itself — an unreferenceable snapshot that old can never start executing.
 * PG profile only (the API composes this sweep with the PG platform store).
 */
export class DebugSnapshotSweep {
  constructor(
    private readonly pool: Pool,
    private readonly store: Pick<AgentPlatformStore, 'purgeExpiredDebugSnapshots'>,
    private readonly options: { batchSize?: number; log?: (error: unknown) => void } = {}
  ) {}

  /** The durable-reference predicate handed to the store's purge method. */
  private isReferenced(tenantId: string): (snapshotId: string) => Promise<boolean> {
    return async (snapshotId) => {
      const ceiling = await this.pool.query(
        `SELECT 1 FROM session_inputs WHERE tenant_id=$1
           AND authority_ceiling#>>'{executionBinding,agentDebug,snapshotId}'=$2 LIMIT 1`,
        [tenantId, snapshotId]
      );
      if (ceiling.rowCount) return true;
      const binding = await this.pool.query(
        `SELECT 1 FROM agent_runs WHERE tenant_id=$1
           AND binding->'agentDebug'->>'snapshotId'=$2 LIMIT 1`,
        [tenantId, snapshotId]
      );
      return !!binding.rowCount;
    };
  }

  /** One bounded pass over every tenant with purgeable candidates. */
  async runOnce(): Promise<number> {
    const batchSize = Math.max(1, this.options.batchSize ?? 100);
    const cutoff = new Date(Date.now() - DEBUG_SNAPSHOT_ADMISSION_WINDOW_MS);
    const tenants = await this.pool.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM agent_authoring_snapshots
       WHERE purpose = 'debug' AND created_at < $1`,
      [cutoff]
    );
    const failures: unknown[] = [];
    let purged = 0;
    for (const row of tenants.rows) {
      try {
        purged += await this.store.purgeExpiredDebugSnapshots({
          tenantId: row.tenant_id,
          now: new Date(),
          admissionWindowMs: DEBUG_SNAPSHOT_ADMISSION_WINDOW_MS,
          isReferenced: this.isReferenced(row.tenant_id),
          limit: batchSize
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      this.options.log?.(new AggregateError(failures, 'Debug snapshot sweep pass failed'));
      throw new AggregateError(failures, 'Debug snapshot sweep pass failed');
    }
    return purged;
  }
}
