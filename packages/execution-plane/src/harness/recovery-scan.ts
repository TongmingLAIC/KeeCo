/**
 * Startup adoption scan: the durable set of bridged
 * runs THIS process can legitimately adopt after a restart or crash.
 *
 * A run is adoptable when its code and session history are recoverable from
 * the database alone, per its ORIGINAL publication (waiting for new user
 * requests does not count as work done):
 *
 * - `pending` + sealed `harness` + (no sealed publication, or the one this
 *   process's active generation serves): never started, or claimed but never
 *   fed — its inputs, if any, sit durably undelivered and reconcile at claim
 *   time.
 * - `running` + sealed `harness` + a session mapping whose writer lease is
 *   dead or released: the previous holder is gone; claimQueuedRun legitimizes
 *   the takeover (dead-fence adoption), demotes the dead holder's unsettled
 *   intents to external-unknown, and the stored session log replays from the
 *   database.
 *
 * A running run with a LIVE mapping lease is somebody's active hold — the
 * scan excludes it, and even a race between scan and route collapses into
 * claimQueuedRun's atomic writer-conflict refusal. Legacy (and unknown-kind)
 * runs are
 * the legacy loop's forever. The scan never starts anything itself: each
 * entry feeds the ids to its OWN routing callback, which re-loads every
 * durable fact and re-validates the claim atomically before any side effect.
 */

import type { Pool } from 'pg';
import { numberedParameters } from '@keeco/storage';

/** One adoptable run as durable facts present it (the router re-loads all). */
export interface BridgeRecoverableRun {
  readonly runId: string;
  readonly tenantId: string;
}

export interface BridgeRecoveryScanOptions {
  /** Upper bound on adopted runs per scan; default 100. */
  readonly limit?: number;
}

/**
 * The scan over the shared ledger tables (migrations 0146/0147/0151).
 * `publicationId` is the ACTIVE generation's publication — a run sealed to a
 * different publication stays pending for a process that can serve its seal.
 */
export async function scanBridgeRecoverableRuns(
  pool: Pool,
  publicationId: string,
  options: BridgeRecoveryScanOptions = {}
): Promise<readonly BridgeRecoverableRun[]> {
  const limit = options.limit ?? 100;
  const result = await pool.query<{ id: string; tenant_id: string }>(
    numberedParameters(`SELECT r.id, r.tenant_id
     FROM agent_runs r
     LEFT JOIN resource_run_dispatch_fairness fair ON fair.actor=COALESCE(r.binding#>>'{principal,subject,id}',r.input#>>'{principal,subject,id}',r.tenant_id)
     WHERE keeco_owns_execution(r.execution_scope) AND r.execution_kind = 'harness'
       AND (r.composition_publication_id IS NULL OR r.composition_publication_id = ?)
       -- A dead parent needs no worker while its already-submitted graph runs.
       -- Missing children remain eligible: recovery resubmits the same command key.
       AND NOT EXISTS (
         SELECT 1 FROM agent_call_correlations c JOIN agent_runs child
           ON child.parent_run_id=r.id AND child.tenant_id=r.tenant_id
           AND child.binding#>>'{graph,fragment,callId}'=substring(c.call_id FROM 6)
         WHERE c.run_id=r.id AND c.kind='tool' AND c.receipt IS NULL
           AND c.dispatch_state IN ('in-flight','external-unknown')
           AND c.intent->>'childWait'='session-plan-v1'
           AND c.intent#>>'{executionPin,capability}'='agent.executePlan'
           AND child.status IN ('pending','running')
           AND c.intent_recorded_at > now()-interval '120 seconds'
           AND r.barrier->>'active'='false'
           AND (r.budget->>'runDeadlineMs' IS NULL OR
             r.created_at + (r.budget->>'runDeadlineMs')::double precision * interval '1 millisecond' > now())
           AND (r.input#>>'{sessionContext,budgetDeadlineAt}' IS NULL OR
             (r.input#>>'{sessionContext,budgetDeadlineAt}')::double precision > extract(epoch FROM now())*1000)
           AND NOT EXISTS (SELECT 1 FROM agent_run_inputs i WHERE i.run_id=r.id AND i.created_at >= c.intent_recorded_at)
       )
       AND (
         r.status = 'pending'
         OR (
           r.status = 'running'
           AND EXISTS (SELECT 1 FROM agent_session_mappings m WHERE m.run_id = r.id)
           AND NOT EXISTS (
             SELECT 1 FROM agent_session_mappings live
             WHERE live.run_id = r.id AND live.released_at IS NULL AND live.lease_expires_at > now()
           )
         )
       )
     ORDER BY fair.served_at NULLS FIRST, r.created_at, r.id
     LIMIT ?`),
    [publicationId, limit]
  );
  return result.rows.map((row) => ({ runId: row.id, tenantId: row.tenant_id }));
}

/**
 * Route one adoption round nominee by nominee. The scan order is fixed, so a
 * run whose routing throws is reported on its own and the round moves on —
 * otherwise a run that fails on every pass holds back every run behind it on
 * every pass. A failing scan rejects before anything is routed.
 */
export async function adoptBridgeRecoverableRuns(options: {
  readonly scan: () => Promise<readonly BridgeRecoverableRun[]>;
  readonly route: (entry: BridgeRecoverableRun) => Promise<unknown>;
  readonly onFailed: (entry: BridgeRecoverableRun, error: unknown) => void;
}): Promise<void> {
  const recoverable = await options.scan();
  for (const entry of recoverable) {
    try {
      await options.route(entry);
    } catch (error) {
      options.onFailed(entry, error);
    }
  }
}
