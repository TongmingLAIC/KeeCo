import {
  authorizeMeetingResearch,
  releasedRunSql,
  type RunRecord,
  type SqliteStoreDatabase
} from '@keeco/agent-runtime';
import {
  applyDomainMigrations,
  sqliteEngine,
  type SqliteDriverPort,
  type StorageTransaction
} from '@keeco/storage/driver';
import { SqlRunLedger, runLedgerKey, type RunAuthorizationVerdict } from './run-ledger-store.js';
import { agentSessionLog } from './session-log.js';

/** The run key every local writer of a run coordinates on, the run store's included. */
export const sqliteRunCoordinateKey = runLedgerKey;

export interface SqliteRunLedgerOptions {
  readonly now?: () => Date;
  /** Writer lease window; keep the default unless a role needs longer. */
  readonly leaseMs?: number;
}

const jsonScalar = (path: string) =>
  `CASE WHEN json_valid(intent) THEN CAST(json_extract(intent, '${path}') AS TEXT) END`;

/** The correlation columns PostgreSQL 0975 derives, in the database the run store owns. */
const CORRELATION_REQUEST_COLUMNS_SQL = `
ALTER TABLE agent_call_correlations ADD COLUMN request_purpose TEXT
  GENERATED ALWAYS AS (${jsonScalar('$.request.purpose')}) VIRTUAL;
ALTER TABLE agent_call_correlations ADD COLUMN boundary_version TEXT
  GENERATED ALWAYS AS (${jsonScalar('$.request.boundary.version')}) VIRTUAL;
`;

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

export class SqliteRunLedgerPort extends SqlRunLedger {
  constructor(
    database: SqliteStoreDatabase & Partial<Pick<SqliteDriverPort, 'migrate'>>,
    options: SqliteRunLedgerOptions = {}
  ) {
    const migrate = database.migrate?.bind(database);
    super(sqliteEngine(database), {
      sessionLog: agentSessionLog('exclusive-file'),
      authorize: authorizeLocalRun,
      expiredLeaseRefuses: false,
      ...(options.now ? { now: options.now } : {}),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
      ...(migrate
        ? {
            prepare: () =>
              applyDomainMigrations(
                { query: database.query.bind(database), migrate },
                'run-ledger',
                [
                  {
                    version: 1,
                    statements: [{ sql: CORRELATION_REQUEST_COLUMNS_SQL, script: true }]
                  }
                ]
              )
          }
        : {})
    });
  }
}
