import {
  authorizeSessionMembership,
  releasedRunSql,
  type ResourceUses,
  type RunRecord
} from '@keeco/agent-runtime';
import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { SqlRunLedger, type RunAuthorizationVerdict } from './run-ledger-store.js';
import { agentSessionLog } from './session-log.js';

export interface LocalRunLedgerOptions {
  readonly resourceUses?: ResourceUses;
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
      `SELECT tenant_id, workspace_id, session_id, session_stop_epoch, run_role, idempotency_key,
              CAST(input -> 'principal' AS TEXT) AS principal,
              CAST(input -> 'sessionContext' -> 'sessionId' AS TEXT) AS context_session_id,
              CAST(input -> 'sessionContext' -> 'sourceInputSeq' AS TEXT) AS source_seq,
              CAST(input -> 'sessionContext' -> 'answeringInputSeq' AS TEXT) AS answering_seq,
              CAST(input -> 'sessionContext' -> 'executionOptions' -> 'taskMode' AS TEXT) AS task_mode
         FROM agent_runs WHERE id = ?`,
      [runId],
      'ledger.authorize'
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
  const fact = <T>(key: string): T | undefined =>
    row[key] == null ? undefined : (JSON.parse(String(row[key])) as T);
  const principal = fact<RunRecord['input']['principal']>('principal');
  const sourceInputSeq = fact<number>('source_seq');
  if (
    !principal ||
    principal.tenantId !== row['tenant_id'] ||
    principal.workspaceId !== row['workspace_id'] ||
    fact<string>('context_session_id') !== sessionId ||
    sourceInputSeq === undefined ||
    !Number.isSafeInteger(sourceInputSeq) ||
    sourceInputSeq < 0
  )
    return denied('session_authorization_missing');
  const membership = {
    sql: `SELECT 1 FROM sessions s JOIN session_memberships m
       ON m.session_id = s.id AND m.tenant_id = s.tenant_id
     WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
       -- The released task includes its descendants while the queue stays held.
       AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
       AND s.stop_epoch IS ?
       AND m.principal_type = ? AND m.principal_id = ? AND m.status = 'active'
       AND m.role IN ('owner','editor')
       AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= ?)`,
    params: [
      sessionId,
      row['tenant_id'] ?? null,
      runId,
      row['session_stop_epoch'] ?? null,
      principal.subject.kind === 'user' ? 'human' : 'service',
      principal.subject.id,
      sourceInputSeq
    ]
  };
  const { verdict } = await authorizeSessionMembership(tx, membership, {
    subjects: 'owner',
    sessionId,
    answeringInputSeq: fact<number>('answering_seq') ?? sourceInputSeq,
    taskMode: fact<string>('task_mode')
  });
  if (!verdict.ok) return verdict;
  if (row['run_role'] === 'child') {
    const delegation = await tx.query(
      `SELECT 1 FROM session_delegations d WHERE d.session_id = ? AND d.tenant_id = ?
       AND (d.child_run_id = ? OR (? = 'delegation:' || d.id AND d.child_run_id IS NULL))
       AND d.state IN ('pending','dispatched','waiting_question','awaiting_resolution')`,
      [sessionId, row['tenant_id'] ?? null, runId, row['idempotency_key'] ?? null],
      'ledger.delegation'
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
      resourceUses: options.resourceUses,
      ...(options.now ? { now: options.now } : {}),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
      ...(options.prepare ? { prepare: options.prepare, modelInputParts: true } : {})
    });
  }
}
