import {
  bridgedApprovalPolicy,
  reconcileBridgedApproval,
  type LiveApprovalPolicy
} from './run-tool-approval-policy.js';
/**
 * Durable bridged tool approvals on PostgreSQL (P11/V94 审批继续).
 *
 * The bridge loop's `ask` decisions persist as first-class ledger rows
 * (agent_run_tool_approvals, migration 0155) — SEPARATE from the legacy
 * run_calls.approval column, which keeps serving legacy-loop runs. The
 * semantics this port guarantees:
 *
 * - record is idempotent per (run_id, call_id): same digest resumes, a
 *   decided row replays (the crash-window human decision applies to the
 *   next holder's re-execution), a different digest refuses. A contextual
 *   review that allows the exact call under the live policy also releases
 *   a pending ask that only a former policy raised;
 * - the decision entry verifies the digest and the pending status under the
 *   row lock (never last-write-wins over a changed ask);
 * - expiry is evaluated against the DATABASE clock — one authority with the
 *   lease/writer-fence checks elsewhere in the ledger;
 * - terminal runs cancel their pending rows (nothing stays actionable).
 */
import type { Pool, PoolClient } from 'pg';
import type {
  BridgedApprovalRecordOutcome,
  BridgedToolApprovalRecord,
  RunToolApprovalPort
} from '@keeco/harness';

interface ApprovalRow {
  readonly run_id: string;
  readonly runtime_session_id: string;
  readonly call_id: string;
  readonly tool_name: string;
  readonly arguments_digest: string;
  readonly arguments_json: unknown;
  readonly reason: string | null;
  readonly status: string;
  readonly writer_fence: string;
  readonly requested_at: Date;
  readonly expires_at: Date;
  readonly decided_at: Date | null;
  readonly decided_by: string | null;
  readonly policy_revision: number | null;
}

function toRecord(row: ApprovalRow): BridgedToolApprovalRecord {
  const status = row.status as BridgedToolApprovalRecord['status'];
  return {
    runId: row.run_id,
    runtimeSessionId: row.runtime_session_id,
    callId: row.call_id,
    toolName: row.tool_name,
    argumentsDigest: row.arguments_digest,
    ...(['delegation-required', 'operation-confirmation', 'mandatory-confirmation'].includes(
      row.reason ?? ''
    )
      ? { approvalReason: row.reason as NonNullable<BridgedToolApprovalRecord['approvalReason']> }
      : {}),
    // The column is jsonb: pg hands back the PARSED value, but the contract
    // surface carries the canonical JSON TEXT the approvals surface renders
    // (string | null) — re-serialize whatever shape the driver returns.
    argumentsJson:
      row.arguments_json === null || row.arguments_json === undefined
        ? null
        : typeof row.arguments_json === 'string'
          ? row.arguments_json
          : JSON.stringify(row.arguments_json),
    status,
    writerFence: row.writer_fence,
    requestedAt: row.requested_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    decidedBy: row.decided_by
  };
}

/** How often a waiting dispatch polls the row (bounded by expires_at). */
const APPROVAL_POLL_MS = 250;

export class PgRunToolApprovalPort implements RunToolApprovalPort {
  constructor(private readonly pool: Pool) {}

  async recordPendingApproval(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly callId: string;
    readonly oncePerRun?: true;
    readonly toolName: string;
    readonly argumentsDigest: string;
    readonly argumentsJson: string | null;
    readonly reason: string | null;
    readonly reviewedDecision?: { readonly id: string; readonly authorityDigest: string };
    readonly policyRevision?: number;
    readonly policySideEffect?: 'none' | 'idempotent' | 'external-unknown';
    readonly writerFence: string;
    readonly expiresAt: Date;
  }): Promise<BridgedApprovalRecordOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize recording with permission changes, including check→record races.
      const policy = (
        await client.query<LiveApprovalPolicy>(
          `SELECT COALESCE(approval_policy->>'mode', input->>'approvalMode', 'on_demand') AS mode,
          COALESCE((approval_policy->>'revision')::int, 0) AS revision, (barrier->>'active')::boolean AS stopped,
          approval_policy->>'updatedBy' AS actor, status FROM agent_runs WHERE id=$1 FOR UPDATE`,
          [input.runId]
        )
      ).rows[0];
      const decision = bridgedApprovalPolicy(input, policy);
      // Lazy expiry first: a row whose deadline passed while nobody looked
      // is cancelled before any verdict is derived from it (the database
      // clock is the authority — the same clock the fence checks use).
      await this.expireRow(client, input.runId, input.callId);
      const existing = await client.query<ApprovalRow>(
        `SELECT * FROM agent_run_tool_approvals WHERE run_id = $1 AND call_id = $2 FOR UPDATE`,
        [input.runId, input.callId]
      );
      const row = existing.rows[0];
      if (row) {
        if (
          row.arguments_digest !== input.argumentsDigest ||
          row.tool_name !== input.toolName ||
          row.runtime_session_id !== input.runtimeSessionId
        ) {
          await client.query('COMMIT');
          return { outcome: 'refused', reason: 'digest-mismatch' };
        }
        const change = reconcileBridgedApproval(row, decision, input, policy);
        const current = change
          ? (
              await client.query<ApprovalRow>(
                `UPDATE agent_run_tool_approvals
               SET status=$3, decided_at=CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, decided_by=$4,
                   policy_revision=$5, reason=$6 WHERE run_id=$1 AND call_id=$2 RETURNING *`,
                [
                  input.runId,
                  input.callId,
                  change.status,
                  change.approver,
                  change.revision,
                  change.reason
                ]
              )
            ).rows[0]!
          : row;
        await client.query('COMMIT');
        return {
          outcome: current.status === 'pending' ? 'resumed' : 'replay',
          record: toRecord(current)
        };
      }
      if (input.oncePerRun && !policy) throw new Error('selected_approval_run_unavailable');
      if (
        input.oncePerRun &&
        (
          await client.query(
            'SELECT 1 FROM agent_run_tool_approvals WHERE run_id=$1 AND tool_name=$2 LIMIT 1',
            [input.runId, input.toolName]
          )
        ).rows.length
      ) {
        await client.query('COMMIT');
        return { outcome: 'refused', reason: 'selection-already-used' };
      }
      const inserted = await client.query<ApprovalRow>(
        `INSERT INTO agent_run_tool_approvals
           (run_id, runtime_session_id, call_id, tool_name, arguments_digest,
            arguments_json, reason, status, writer_fence, requested_at, expires_at, policy_revision, decided_at, decided_by, policy_side_effect)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $11, $8, now(), $9, $10, CASE WHEN $11='approved' THEN now() END, $12, $13)
         RETURNING *`,
        [
          input.runId,
          input.runtimeSessionId,
          input.callId,
          input.toolName,
          input.argumentsDigest,
          input.argumentsJson,
          input.reason,
          input.writerFence,
          input.expiresAt.toISOString(),
          decision.revision,
          decision.approver ? 'approved' : 'pending',
          decision.approver,
          input.policySideEffect ?? null
        ]
      );
      await client.query('COMMIT');
      return { outcome: 'recorded', record: toRecord(inserted.rows[0]!) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async awaitApproval(
    runId: string,
    callId: string,
    signal: AbortSignal
  ): ReturnType<RunToolApprovalPort['awaitApproval']> {
    for (;;) {
      if (signal.aborted) return 'cancelled';
      const row = await this.readOne(runId, callId);
      if (!row) return 'cancelled';
      if (row.status === 'approved')
        return row.decidedBy?.startsWith('policy:') ? 'approved-by-policy' : 'approved';
      if (row.status === 'rejected') return 'rejected';
      if (row.status === 'cancelled') return row.decidedBy === 'expired' ? 'expired' : 'cancelled';
      // pending: the durable upper bound decides expiry, not the waiter.
      if (Date.parse(row.expiresAt) <= Date.now()) {
        await this.expireRow(this.pool, runId, callId).catch(() => {});
        return 'expired';
      }
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve(null);
        };
        const timer = setTimeout(finish, APPROVAL_POLL_MS);
        timer.unref?.();
        signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      });
    }
  }

  async decideApproval(input: {
    readonly runId: string;
    readonly callId: string;
    readonly decision: 'approved' | 'rejected';
    readonly requestDigest: string;
    readonly decidedBy: string;
    readonly now: Date;
  }): Promise<
    | { outcome: 'decided'; record: BridgedToolApprovalRecord }
    | { outcome: 'refused'; reason: 'not-found' | 'not-pending' | 'expired' | 'digest-mismatch' }
  > {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Match recordPendingApproval and mode changes: lock the run before its approval row.
      await client.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [input.runId]);
      // No lazy expiry here: a REFUSED decision mutates nothing ("expiry
      // decides nothing") — the UPDATE's own `expires_at > now()` guard
      // keeps a lapsed row undecidable, and the wait path's lazy expiry
      // stays the single writer of the expired flip.
      const updated = await client.query<ApprovalRow>(
        `UPDATE agent_run_tool_approvals
         SET status = $3, decided_at = $4, decided_by = $5
         WHERE run_id = $1 AND call_id = $2 AND status = 'pending'
           AND arguments_digest = $6 AND expires_at > now()
           AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=$1 AND r.status='running'
             AND (r.barrier->>'active')::boolean IS NOT TRUE
             AND ($3 <> 'approved' OR $5 NOT LIKE 'policy:%' OR (
               $5 = 'policy:recheck:' || COALESCE(r.approval_policy->>'revision', '0')
               AND (reason='delegation-required' OR (policy_revision IS NOT NULL AND COALESCE(reason,'') <> 'mandatory-confirmation'))
             )))
         RETURNING *`,
        [
          input.runId,
          input.callId,
          input.decision,
          input.now.toISOString(),
          input.decidedBy,
          input.requestDigest
        ]
      );
      const row = updated.rows[0];
      if (row) {
        await client.query('COMMIT');
        return { outcome: 'decided', record: toRecord(row) };
      }
      // Refusal reason from the row's actual state (never guess from the
      // update count): absent, not pending anymore, expired, or digest.
      const current = await client.query<ApprovalRow>(
        `SELECT * FROM agent_run_tool_approvals WHERE run_id = $1 AND call_id = $2`,
        [input.runId, input.callId]
      );
      await client.query('COMMIT');
      const present = current.rows[0];
      if (!present) return { outcome: 'refused', reason: 'not-found' };
      if (present.status !== 'pending') {
        // expireRow above already flipped a lapsed row under
        // decided_by='expired' — that refusal is 'expired', never the
        // generic 'not-pending' (an expired ask decides nothing).
        if (present.status === 'cancelled' && present.decided_by === 'expired')
          return { outcome: 'refused', reason: 'expired' };
        return { outcome: 'refused', reason: 'not-pending' };
      }
      if (present.expires_at.getTime() <= input.now.getTime())
        return { outcome: 'refused', reason: 'expired' };
      return { outcome: 'refused', reason: 'digest-mismatch' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async listApprovals(runId: string): Promise<readonly BridgedToolApprovalRecord[]> {
    const rows = await this.pool.query<ApprovalRow>(
      `SELECT * FROM agent_run_tool_approvals WHERE run_id = $1 ORDER BY requested_at ASC`,
      [runId]
    );
    const nowMs = Date.now();
    return rows.rows.map((row) => {
      const record = toRecord(row);
      // The surface never shows an expired row as actionable — it is a
      // fact of history only (the row keeps its stored status; the
      // decision entry is the single writer of the expired flip).
      return record.status === 'pending' && Date.parse(record.expiresAt) <= nowMs
        ? { ...record, status: 'cancelled' as const }
        : record;
    });
  }

  async cancelPendingApprovals(runId: string): Promise<number> {
    const updated = await this.pool.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = now(), decided_by = 'terminal-run'
       WHERE run_id = $1 AND status = 'pending' AND expires_at > now()`,
      [runId]
    );
    return updated.rowCount ?? 0;
  }

  /** Read one row without a client (pool query). */
  private async readOne(runId: string, callId: string): Promise<BridgedToolApprovalRecord | null> {
    const rows = await this.pool.query<ApprovalRow>(
      `SELECT * FROM agent_run_tool_approvals WHERE run_id = $1 AND call_id = $2`,
      [runId, callId]
    );
    const row = rows.rows[0];
    return row ? toRecord(row) : null;
  }

  /**
   * Flip a row whose deadline passed to 'cancelled' — evaluated against the
   * DATABASE clock (`now()`), the same authority the fence checks use.
   * Accepts the pool (standalone) or a client (inside a transaction).
   */
  private async expireRow(
    querier: Pool | PoolClient,
    runId: string,
    callId: string
  ): Promise<void> {
    await querier.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = now(), decided_by = 'expired'
       WHERE run_id = $1 AND call_id = $2 AND status = 'pending' AND expires_at <= now()`,
      [runId, callId]
    );
  }
}
