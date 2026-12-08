import type {
  BridgedApprovalRecordOutcome,
  BridgedToolApprovalRecord,
  RunToolApprovalPort
} from '@keeco/harness';
import {
  StorageEngineError,
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  bridgedApprovalPolicy,
  reconcileBridgedApproval,
  type LiveApprovalPolicy
} from './run-tool-approval-policy.js';
import { sqliteRunCoordinateKey } from './run-ledger-sqlite.js';

/**
 * Durable approvals of the bridge loop's `ask` decisions.
 *
 * - a record is idempotent per (run_id, call_id): the same digest resumes, a
 *   decided row replays to the next holder's re-execution, a different digest
 *   refuses. A contextual review that allows the exact call under the live
 *   policy also releases a pending ask that only a former policy raised;
 * - a decision verifies the digest, the pending status and the deadline in
 *   the statement that writes it, while the run row it depends on is held;
 * - terminal runs cancel their pending rows.
 *
 * Every writer of the run row holds it before writing an approval row, so
 * holding the run row here excludes them; this store's own writers also
 * share the run coordinate key.
 */

export const agentRunToolApprovalsTable = defineTable({
  name: 'agent_run_tool_approvals',
  columns: {
    run_id: { type: 'text' },
    runtime_session_id: { type: 'text' },
    call_id: { type: 'text' },
    tool_name: { type: 'text' },
    arguments_digest: { type: 'text' },
    arguments_json: { type: 'json', nullable: true },
    reason: { type: 'text', nullable: true },
    status: { type: 'text' },
    writer_fence: { type: 'text' },
    requested_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' },
    decided_at: { type: 'timestamp', nullable: true },
    decided_by: { type: 'text', nullable: true },
    policy_revision: { type: 'integer', nullable: true },
    policy_side_effect: { type: 'text', nullable: true },
    explanation: { type: 'text', nullable: true }
  },
  unique: [['run_id', 'call_id']]
});

type Row = Record<string, EngineValue>;

const APPROVAL_COLUMNS = `run_id, runtime_session_id, call_id, tool_name, arguments_digest,
  arguments_json, reason, explanation, status, writer_fence, requested_at, expires_at, decided_at,
  decided_by, policy_revision`;

const APPROVAL_REASONS = [
  'delegation-required',
  'operation-confirmation',
  'mandatory-confirmation'
];

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function toRecord(row: Row): BridgedToolApprovalRecord {
  const reason = text(row['reason']);
  return {
    runId: String(row['run_id']),
    runtimeSessionId: String(row['runtime_session_id']),
    callId: String(row['call_id']),
    toolName: String(row['tool_name']),
    explanation: text(row['explanation']),
    argumentsDigest: String(row['arguments_digest']),
    argumentsJson: text(row['arguments_json']),
    ...(reason && APPROVAL_REASONS.includes(reason)
      ? { approvalReason: reason as NonNullable<BridgedToolApprovalRecord['approvalReason']> }
      : {}),
    status: row['status'] as BridgedToolApprovalRecord['status'],
    writerFence: String(row['writer_fence']),
    requestedAt: new Date(String(row['requested_at'])).toISOString(),
    expiresAt: new Date(String(row['expires_at'])).toISOString(),
    decidedAt: row['decided_at'] == null ? null : new Date(String(row['decided_at'])).toISOString(),
    decidedBy: text(row['decided_by'])
  };
}

const jsonField = (value: EngineValue | undefined, field: string): unknown => {
  const parsed = value == null ? null : (JSON.parse(String(value)) as unknown);
  return parsed !== null && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)[field]
    : undefined;
};

const jsonText = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

interface LiveRun extends LiveApprovalPolicy {
  readonly revisionText: string;
}

/**
 * Holds the run row until the transaction ends. A run whose barrier is not
 * explicitly inactive counts as stopped.
 */
async function liveRun(tx: StorageTransaction, runId: string): Promise<LiveRun | undefined> {
  let row: Row | undefined;
  try {
    const [held] = await tx.guard([
      {
        sql: 'SELECT status, input, approval_policy, barrier FROM agent_runs WHERE id = ?',
        params: [runId],
        expectRows: 1
      }
    ]);
    row = held?.rows[0];
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      return undefined;
    throw error;
  }
  if (!row) return undefined;
  const revision = jsonField(row['approval_policy'], 'revision');
  return {
    mode: (jsonText(jsonField(row['approval_policy'], 'mode')) ??
      jsonText(jsonField(row['input'], 'approvalMode')) ??
      'on_demand') as LiveApprovalPolicy['mode'],
    revision: Number(revision ?? 0),
    revisionText: jsonText(revision) ?? '0',
    actor: jsonText(jsonField(row['approval_policy'], 'updatedBy')),
    status: String(row['status']),
    stopped: jsonField(row['barrier'], 'active') !== false
  };
}

const expired = (row: Row, now: Date) => Date.parse(String(row['expires_at'])) <= now.getTime();

/** How often a waiting dispatch polls the row (bounded by expires_at). */
const APPROVAL_POLL_MS = 250;

export interface RunToolApprovalOptions {
  readonly pollMs?: number;
  readonly now?: () => Date;
}

export class SqlRunToolApprovalPort implements RunToolApprovalPort {
  private readonly pollMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    options: RunToolApprovalOptions = {}
  ) {
    this.pollMs = options.pollMs ?? APPROVAL_POLL_MS;
    this.now = options.now ?? (() => new Date());
  }

  private run<T>(runId: string, work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.engine.coordinate(sqliteRunCoordinateKey(runId), () => this.engine.transact(work));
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
    readonly explanation?: string | null;
    readonly reviewedDecision?: { readonly id: string; readonly authorityDigest: string };
    readonly policyRevision?: number;
    readonly policySideEffect?: 'none' | 'idempotent' | 'external-unknown';
    readonly writerFence: string;
    readonly expiresAt: Date;
  }): Promise<BridgedApprovalRecordOutcome> {
    return this.run(input.runId, async (tx) => {
      const now = this.now().toISOString();
      const policy = await liveRun(tx, input.runId);
      const decision = bridgedApprovalPolicy(input, policy);
      // A lapsed row is cancelled before any verdict is derived from it.
      await this.expireRow(tx, input.runId, input.callId, now);
      const read = async () =>
        (
          await tx.query(
            `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
            [input.runId, input.callId]
          )
        ).rows[0];
      const existing = await read();
      if (existing) {
        if (
          existing['arguments_digest'] !== input.argumentsDigest ||
          existing['tool_name'] !== input.toolName ||
          existing['runtime_session_id'] !== input.runtimeSessionId
        )
          return { outcome: 'refused', reason: 'digest-mismatch' };
        const change = reconcileBridgedApproval(
          {
            status: String(existing['status']),
            reason: text(existing['reason']),
            policy_revision:
              existing['policy_revision'] == null ? null : Number(existing['policy_revision']),
            decided_by: text(existing['decided_by'])
          },
          decision,
          input,
          policy
        );
        if (change)
          // Compare-and-set on the state the change was derived from: a
          // single-statement cancel does not wait for this transaction.
          await tx.query(
            `UPDATE agent_run_tool_approvals SET status = ?, decided_at = ?, decided_by = ?,
               policy_revision = ?, reason = ?, explanation = ?,
               policy_side_effect = COALESCE(?, policy_side_effect)
             WHERE run_id = ? AND call_id = ? AND status = ?
               AND (decided_by = ? OR (decided_by IS NULL AND CAST(? AS TEXT) IS NULL))`,
            [
              change.status,
              change.approver ? now : null,
              change.approver,
              change.revision,
              change.reason,
              input.explanation ?? null,
              input.policySideEffect ?? null,
              input.runId,
              input.callId,
              existing['status'] ?? null,
              existing['decided_by'] ?? null,
              existing['decided_by'] ?? null
            ]
          );
        const current = change ? (await read())! : existing;
        return {
          outcome: current['status'] === 'pending' ? 'resumed' : 'replay',
          record: toRecord(current)
        };
      }
      if (input.oncePerRun && !policy) throw new Error('selected_approval_run_unavailable');
      if (
        input.oncePerRun &&
        (
          await tx.query(
            'SELECT 1 FROM agent_run_tool_approvals WHERE run_id = ? AND tool_name = ? LIMIT 1',
            [input.runId, input.toolName]
          )
        ).rows.length
      )
        return { outcome: 'refused', reason: 'selection-already-used' };
      await tx.query(
        `INSERT INTO agent_run_tool_approvals
           (run_id, runtime_session_id, call_id, tool_name, arguments_digest,
            arguments_json, reason, status, writer_fence, requested_at, expires_at,
            policy_revision, decided_at, decided_by, policy_side_effect, explanation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.runId,
          input.runtimeSessionId,
          input.callId,
          input.toolName,
          input.argumentsDigest,
          input.argumentsJson,
          input.reason,
          decision.approver ? 'approved' : 'pending',
          input.writerFence,
          now,
          input.expiresAt.toISOString(),
          decision.revision,
          decision.approver ? now : null,
          decision.approver,
          input.policySideEffect ?? null,
          input.explanation ?? null
        ]
      );
      return { outcome: 'recorded', record: toRecord((await read())!) };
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
      const now = this.now();
      if (Date.parse(row.expiresAt) <= now.getTime()) {
        await this.expireRow(this.engine, runId, callId, now.toISOString()).catch(() => {});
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
    return this.run(input.runId, async (tx) => {
      const now = input.now.toISOString();
      const run = await liveRun(tx, input.runId);
      const policyApproval = input.decision === 'approved' && input.decidedBy.startsWith('policy:');
      // A policy approval is a recheck under the run's current policy revision.
      const runAllows =
        run?.status === 'running' &&
        !run.stopped &&
        (!policyApproval || input.decidedBy === `policy:recheck:${run.revisionText}`);
      // A refused decision writes nothing: only the wait path flips a lapsed row.
      const updated = runAllows
        ? await tx.query(
            `UPDATE agent_run_tool_approvals SET status = ?, decided_at = ?, decided_by = ?
              WHERE run_id = ? AND call_id = ? AND status = 'pending'
                AND arguments_digest = ? AND expires_at > ?
                AND (? = 0 OR reason = 'delegation-required' OR (policy_revision IS NOT NULL
                  AND COALESCE(reason, '') <> 'mandatory-confirmation'))`,
            [
              input.decision,
              now,
              input.decidedBy,
              input.runId,
              input.callId,
              input.requestDigest,
              now,
              policyApproval ? 1 : 0
            ]
          )
        : { changes: 0 };
      const present = (
        await tx.query(
          `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
          [input.runId, input.callId]
        )
      ).rows[0];
      if (updated.changes === 1) return { outcome: 'decided', record: toRecord(present!) };
      // The refusal reason comes from the row's actual state.
      if (!present) return { outcome: 'refused', reason: 'not-found' };
      if (present['status'] !== 'pending')
        return {
          outcome: 'refused',
          reason:
            present['status'] === 'cancelled' && present['decided_by'] === 'expired'
              ? 'expired'
              : 'not-pending'
        };
      if (expired(present, input.now)) return { outcome: 'refused', reason: 'expired' };
      return { outcome: 'refused', reason: 'digest-mismatch' };
    });
  }

  async listApprovals(runId: string): Promise<readonly BridgedToolApprovalRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? ORDER BY requested_at ASC`,
      [runId]
    );
    const now = this.now();
    // An expired row is history, never actionable; only the wait path flips its status.
    return rows.map((row) => {
      const record = toRecord(row);
      return record.status === 'pending' && expired(row, now)
        ? { ...record, status: 'cancelled' as const }
        : record;
    });
  }

  async cancelPendingApprovals(runId: string): Promise<number> {
    const now = this.now().toISOString();
    const updated = await this.engine.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = ?, decided_by = 'terminal-run'
       WHERE run_id = ? AND status = 'pending' AND expires_at > ?`,
      [now, runId, now]
    );
    return updated.changes;
  }

  private async readOne(runId: string, callId: string): Promise<BridgedToolApprovalRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${APPROVAL_COLUMNS} FROM agent_run_tool_approvals WHERE run_id = ? AND call_id = ?`,
        [runId, callId]
      )
    ).rows[0];
    return row ? toRecord(row) : null;
  }

  private async expireRow(
    on: Pick<StorageEngine, 'query'>,
    runId: string,
    callId: string,
    now: string
  ): Promise<void> {
    await on.query(
      `UPDATE agent_run_tool_approvals
       SET status = 'cancelled', decided_at = ?, decided_by = 'expired'
       WHERE run_id = ? AND call_id = ? AND status = 'pending' AND expires_at <= ?`,
      [now, runId, callId, now]
    );
  }
}
