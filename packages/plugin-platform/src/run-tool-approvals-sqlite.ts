import {
  bridgedApprovalPolicy,
  reconcileBridgedApproval,
  type LiveApprovalPolicy
} from './run-tool-approval-policy.js';
/**
 * Durable bridged tool approvals on the personal-local SQLite owner (T09;
 * SQLite twin of `run-tool-approvals.ts`, same semantics statement for
 * statement):
 *
 * - record is idempotent per (run_id, call_id): same digest resumes, a
 *   decided row replays (the crash-window human decision applies to the
 *   next holder's re-execution), a different digest refuses. A contextual
 *   review that allows the exact call under the live policy also releases
 *   a pending ask that only a former policy raised;
 * - the decision entry verifies the digest and the pending status under the
 *   claim coordinate (never last-write-wins over a changed ask);
 * - expiry is evaluated against ONE clock — SQLite has no server clock, and
 *   the owner file is held by exactly one process (the `.owner` EXCLUSIVE
 *   lock at open), so this port's host clock IS the ledger clock, the same
 *   authority the fence checks in run-ledger-sqlite use;
 * - terminal runs cancel their pending rows (nothing stays actionable).
 *
 * Table: `agent_run_tool_approvals` as created by the agent-runtime domain
 * schema (packages/agent-runtime/src/store/sqlite-schema.ts), mirroring PG
 * migrations 0155 + 0261 column for column. Timestamps are ISO-8601 UTC TEXT
 * (lexicographic order == chronological order), so `expires_at <= ?` guards
 * keep their PG meaning.
 *
 * Locking: PG serializes recordPendingApproval with permission changes via
 * `agent_runs ... FOR UPDATE`; every run-scoped critical section in the
 * SQLite ports shares one coordinate key (see `sqliteRunCoordinateKey`), so
 * recording still cannot interleave with a claim/settlement/receipt on the
 * same run. Decisions and lazy expiry are single guarded UPDATEs — atomic
 * without a transaction, like their PG single-statement forms.
 */
import type {
  BridgedApprovalRecordOutcome,
  BridgedToolApprovalRecord,
  RunToolApprovalPort
} from '@keeco/harness';
import type { SqliteValue } from '@keeco/storage';
import type { SqliteStoreDatabase } from '@keeco/agent-runtime';
import { sqliteRunCoordinateKey } from './run-ledger-sqlite.js';

interface ApprovalRow {
  readonly run_id: string;
  readonly runtime_session_id: string;
  readonly call_id: string;
  readonly tool_name: string;
  readonly arguments_digest: string;
  readonly arguments_json: string | null;
  readonly reason: string | null;
  readonly status: string;
  readonly writer_fence: string;
  readonly requested_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
}

function toRecord(row: ApprovalRow): BridgedToolApprovalRecord {
  const status = row.status as BridgedToolApprovalRecord['status'];
  // The column holds the canonical JSON TEXT the approvals surface renders
  // (string | null) — stored verbatim, returned verbatim (PG re-serializes
  // its parsed jsonb to the same contract shape).
  return {
    runId: row.run_id,
    runtimeSessionId: row.runtime_session_id,
    callId: row.call_id,
    toolName: row.tool_name,
    argumentsDigest: row.arguments_digest,
    argumentsJson: row.arguments_json,
    ...(['delegation-required', 'operation-confirmation', 'mandatory-confirmation'].includes(
      row.reason ?? ''
    )
      ? { approvalReason: row.reason as NonNullable<BridgedToolApprovalRecord['approvalReason']> }
      : {}),
    status,
    writerFence: row.writer_fence,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by
  };
}

const APPROVAL_COLUMNS = `run_id, runtime_session_id, call_id, tool_name, arguments_digest,
  arguments_json, reason, status, writer_fence, requested_at, expires_at, decided_at, decided_by`;

/** How often a waiting dispatch polls the row (bounded by expires_at). */
const APPROVAL_POLL_MS = 250;

export interface SqliteRunToolApprovalOptions {
  readonly pollMs?: number;
}

export class SqliteRunToolApprovalPort implements RunToolApprovalPort {
  private readonly pollMs: number;

  constructor(
    private readonly database: SqliteStoreDatabase,
    options: SqliteRunToolApprovalOptions = {}
  ) {
    this.pollMs = options.pollMs ?? APPROVAL_POLL_MS;
  }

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
    return this.database.coordinate(sqliteRunCoordinateKey(input.runId), async () => {
      // The owner process clock stands in for PG's now() — one authority
      // with the lease/fence checks in the ledger port.
      const now = new Date().toISOString();
      // Serialize recording with permission changes, including check→record
      // races (the coordinate key is the agent_runs row lock's equivalent).
      const policy = (
        await this.database.query(
          `SELECT COALESCE(json_extract(approval_policy, '$.mode'), json_extract(input, '$.approvalMode'), 'on_demand') AS mode,
            COALESCE(json_extract(approval_policy, '$.revision'), 0) AS revision, json_extract(barrier, '$.active') AS stopped,
            json_extract(approval_policy, '$.updatedBy') AS actor, status FROM agent_runs WHERE id = ?`,
          [input.runId]
        )
      ).rows[0] as unknown as LiveApprovalPolicy | undefined;
      const decision = bridgedApprovalPolicy(input, policy);
      // Lazy expiry first: a row whose deadline passed while nobody looked
      // is cancelled before any verdict is derived from it.
      await this.expireRow(input.runId, input.callId, now);
      const read = async () =>
        (
          await this.database.query(
            `SELECT ${APPROVAL_COLUMNS}, policy_revision FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
            [input.runId, input.callId]
          )
        ).rows[0] as unknown as
          (ApprovalRow & { readonly policy_revision: number | null }) | undefined;
      const existing = await read();
      if (existing) {
        if (
          existing.arguments_digest !== input.argumentsDigest ||
          existing.tool_name !== input.toolName ||
          existing.runtime_session_id !== input.runtimeSessionId
        )
          return { outcome: 'refused', reason: 'digest-mismatch' };
        const change = reconcileBridgedApproval(existing, decision, input, policy);
        if (change) {
          await this.database.query(
            `UPDATE agent_run_tool_approvals SET status=?, decided_at=?, decided_by=?, policy_revision=?, reason=?
             WHERE run_id=? AND call_id=? AND status=? AND decided_by IS ?`,
            [
              change.status,
              change.approver ? now : null,
              change.approver,
              change.revision,
              change.reason,
              input.runId,
              input.callId,
              existing.status,
              existing.decided_by
            ]
          );
        }
        const current = change ? (await read())! : existing;
        if (current.status === 'pending') return { outcome: 'resumed', record: toRecord(current) };
        // decided (or cancelled by terminal-run convergence): replay the
        // verdict — the re-execution consumes it instead of re-asking.
        return { outcome: 'replay', record: toRecord(current) };
      }
      if (input.oncePerRun && !policy) throw new Error('selected_approval_run_unavailable');
      if (
        input.oncePerRun &&
        (
          await this.database.query(
            'SELECT 1 FROM agent_run_tool_approvals WHERE run_id=? AND tool_name=? LIMIT 1',
            [input.runId, input.toolName]
          )
        ).rows.length
      ) {
        return { outcome: 'refused', reason: 'selection-already-used' };
      }
      const status = decision.approver ? 'approved' : 'pending';
      await this.database.query(
        `INSERT INTO agent_run_tool_approvals
           (run_id, runtime_session_id, call_id, tool_name, arguments_digest,
            arguments_json, reason, status, writer_fence, requested_at, expires_at,
            policy_revision, decided_at, decided_by, policy_side_effect)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.runId,
          input.runtimeSessionId,
          input.callId,
          input.toolName,
          input.argumentsDigest,
          input.argumentsJson,
          input.reason,
          status,
          input.writerFence,
          now,
          input.expiresAt.toISOString(),
          decision.revision,
          decision.approver ? now : null,
          decision.approver,
          input.policySideEffect ?? null
        ]
      );
      const inserted = (
        await this.database.query(
          `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
          [input.runId, input.callId]
        )
      ).rows[0] as unknown as ApprovalRow;
      return { outcome: 'recorded', record: toRecord(inserted) };
    });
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
        await this.expireRow(runId, callId, new Date().toISOString()).catch(() => {});
        return 'expired';
      }
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve(null);
        };
        const timer = setTimeout(finish, this.pollMs);
        timer.unref?.();
        signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      });
    }
  }

  async decideApproval(
    input: {
      readonly runId: string;
      readonly callId: string;
      readonly decision: 'approved' | 'rejected';
      readonly requestDigest: string;
      readonly decidedBy: string;
      readonly now: Date;
    },
    guards: readonly import('@keeco/storage/driver').SqliteDriverStatement[] = []
  ): Promise<
    | { outcome: 'decided'; record: BridgedToolApprovalRecord }
    | { outcome: 'refused'; reason: 'not-found' | 'not-pending' | 'expired' | 'digest-mismatch' }
  > {
    return this.database.coordinate(sqliteRunCoordinateKey(input.runId), async () => {
      const now = input.now.toISOString();
      // No lazy expiry here: a REFUSED decision mutates nothing ("expiry
      // decides nothing") — the UPDATE's own `expires_at > ?` guard keeps a
      // lapsed row undecidable, and the wait path's lazy expiry stays the
      // single writer of the expired flip. The guarded UPDATE is atomic on
      // its own (PG wraps it in a row-lock transaction it then never uses).
      const updated = (
        await this.database.transaction([
          ...guards,
          {
            sql: `UPDATE agent_run_tool_approvals
         SET status = ?, decided_at = ?, decided_by = ?
         WHERE run_id = ? AND call_id = ? AND status = 'pending'
           AND arguments_digest = ? AND expires_at > ?
           AND EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=run_id AND r.status='running' AND json_extract(r.barrier,'$.active')=0
             AND (? <> 'approved' OR ? NOT LIKE 'policy:%' OR (
               ? = 'policy:recheck:' || COALESCE(json_extract(r.approval_policy,'$.revision'),0)
               AND (reason='delegation-required' OR (policy_revision IS NOT NULL AND COALESCE(reason,'') <> 'mandatory-confirmation'))
             )))`,
            params: [
              input.decision,
              now,
              input.decidedBy,
              input.runId,
              input.callId,
              input.requestDigest,
              now,
              input.decision,
              input.decidedBy,
              input.decidedBy
            ]
          }
        ])
      ).at(-1)!;
      if (updated.changes === 1) {
        const row = (
          await this.database.query(
            `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
            [input.runId, input.callId]
          )
        ).rows[0] as unknown as ApprovalRow;
        return { outcome: 'decided', record: toRecord(row) };
      }
      // Refusal reason from the row's actual state (never guess from the
      // update count): absent, not pending anymore, expired, or digest.
      const present = (
        await this.database.query(
          `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
          [input.runId, input.callId]
        )
      ).rows[0] as unknown as ApprovalRow | undefined;
      if (!present) return { outcome: 'refused', reason: 'not-found' };
      if (present.status !== 'pending') {
        // expireRow above already flipped a lapsed row under
        // decided_by='expired' — that refusal is 'expired', never the
        // generic 'not-pending' (an expired ask decides nothing).
        if (present.status === 'cancelled' && present.decided_by === 'expired')
          return { outcome: 'refused', reason: 'expired' };
        return { outcome: 'refused', reason: 'not-pending' };
      }
      if (present.expires_at <= input.now.toISOString())
        return { outcome: 'refused', reason: 'expired' };
      return { outcome: 'refused', reason: 'digest-mismatch' };
    });
  }

  async listApprovals(runId: string): Promise<readonly BridgedToolApprovalRecord[]> {
    const rows = (
      await this.database.query(
        `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? ORDER BY requested_at ASC`,
        [runId]
      )
    ).rows as unknown as ApprovalRow[];
    const nowMs = Date.now();
    return rows.map((row) => {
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
    const updated = await this.database.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = ?, decided_by = 'terminal-run'
       WHERE run_id = ? AND status = 'pending' AND expires_at > ?`,
      [new Date().toISOString(), runId, new Date().toISOString()] as SqliteValue[]
    );
    return updated.changes;
  }

  private async readOne(runId: string, callId: string): Promise<BridgedToolApprovalRecord | null> {
    const row = (
      await this.database.query(
        `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
        [runId, callId]
      )
    ).rows[0] as unknown as ApprovalRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Flip a row whose deadline passed to 'cancelled' (single guarded
   * UPDATE — atomic without a wrapping transaction, like PG's). */
  private async expireRow(runId: string, callId: string, now: string): Promise<void> {
    await this.database.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = ?, decided_by = 'expired'
       WHERE run_id = ? AND call_id = ? AND status = 'pending' AND expires_at <= ?`,
      [now, runId, callId, now]
    );
  }
}
