import { authorizeMeetingResearch, releasedRunSql, type RunRecord } from '@keeco/agent-runtime';
import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { SqlRunLedger, type RunAuthorizationVerdict } from './run-ledger-store.js';
import { agentSessionLog } from './session-log.js';

export interface LocalRunLedgerOptions {
  readonly now?: () => Date;
  /** Writer lease window; keep the default unless a role needs longer. */
  readonly leaseMs?: number;
  /** Applies the host's run-ledger schema before the first dispatch. */
  readonly prepare?: () => Promise<void>;
}

/**
 * The verdict of agent-runtime's `revalidateSessionRun` on the local session
 * tables. Fails closed: a missing sessions schema is a SQL error, never an
 * authorization.
 */
async function authorizeLocalRun(
  tx: StorageTransaction,
  runId: string
): Promise<RunAuthorizationVerdict> {
  const row = (
    await tx.query(
      `SELECT tenant_id, workspace_id, session_id, session_stop_epoch, run_role, idempotency_key, input
         FROM agent_runs WHERE id = ?`,
      [runId]
    )
  ).rows[0];
  const denied = (reason: string) => ({
    ok: false as const,
    reason,
    message: '会话执行授权已失效，已停止继续派发。'
  });
  if (!row) return denied('run_missing');
  const sessionId = row['session_id'] === null ? null : String(row['session_id']);
  // Non-Session business runs keep their existing binding policy.
  if (!sessionId) return { ok: true };
  const input = JSON.parse(String(row['input'])) as RunRecord['input'];
  const principal = input.principal;
  const context = input.sessionContext;
  if (
    !principal ||
    principal.tenantId !== row['tenant_id'] ||
    principal.workspaceId !== row['workspace_id'] ||
    !context ||
    context.sessionId !== sessionId ||
    !Number.isSafeInteger(context.sourceInputSeq) ||
    context.sourceInputSeq < 0
  )
    return denied('session_authorization_missing');
  const membership = await tx.query(
    `SELECT 1 FROM sessions s JOIN session_memberships m
       ON m.session_id = s.id AND m.tenant_id = s.tenant_id
     WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
       -- The released task includes its descendants while the queue stays held.
       AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
       AND s.stop_epoch IS ?
       AND m.principal_type = ? AND m.principal_id = ? AND m.status = 'active'
       AND m.role IN ('owner','editor')
       AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= ?)`,
    [
      sessionId,
      row['tenant_id'] ?? null,
      runId,
      row['session_stop_epoch'] ?? null,
      principal.subject.kind === 'user' ? 'human' : 'service',
      principal.subject.id,
      context.sourceInputSeq
    ]
  );
  if (!membership.rows.length) return denied('session_authorization_revoked');
  if (
    !(await authorizeMeetingResearch(
      async (sql, values) => (await tx.query(sql, values)).rows,
      'owner',
      sessionId,
      context.answeringInputSeq ?? context.sourceInputSeq,
      context.executionOptions?.taskMode
    ))
  )
    return denied('meeting_research_source_changed');
  if (row['run_role'] === 'child') {
    const delegation = await tx.query(
      `SELECT 1 FROM session_delegations d WHERE d.session_id = ? AND d.tenant_id = ?
       AND (d.child_run_id = ? OR (? = 'delegation:' || d.id AND d.child_run_id IS NULL))
       AND d.state IN ('pending','dispatched','waiting_question','awaiting_resolution')`,
      [sessionId, row['tenant_id'] ?? null, runId, row['idempotency_key'] ?? null]
    );
    if (!delegation.rows.length) return denied('delegation_authorization_revoked');
  }
  return { ok: true };
}

/** The run ledger of a personal host, the only writer of its database file. */
export class LocalRunLedger extends SqlRunLedger {
  constructor(engine: StorageEngine, options: LocalRunLedgerOptions = {}) {
    super(engine, {
      sessionLog: agentSessionLog('exclusive-file'),
      authorize: authorizeLocalRun,
      expiredLeaseRefuses: false,
      ...(options.now ? { now: options.now } : {}),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
      ...(options.prepare ? { prepare: options.prepare } : {})
    });
  }
}
