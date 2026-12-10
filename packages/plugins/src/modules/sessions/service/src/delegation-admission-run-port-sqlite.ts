/**
 * A2 real SessionAdmissionRunPort over the single-owner SQLite ledger — the
 * run-facts SqliteSessionAdmission must ask A04 for instead of guessing
 * (its own scan comment: "run and delegation liveness are asked of A04").
 * Replaces the A1 UnavailableSessionAdmissionRunPort stub in the
 * personal-local composition: with a real ledger under it, admission can
 * finally schedule instead of honestly refusing.
 *
 * Every query is the PG twin (admission-pg.ts / pg.ts) statement for
 * statement, parameter-for-parameter, over the same tables the sessions and
 * agent-runtime domains already own in this database file:
 * - LIVE_ROOT_SQL (admission-pg.ts:39): run_role IN ('root','continuation')
 *   AND parent_run_id IS NULL AND status IN ('pending','running','canceling');
 * - liveRunIds: the recursive tree CTE (admission-pg.ts:239-246) — 'session'
 *   seeds every live run, 'run' seeds the live mainline root and recurses
 *   into live children;
 * - liveRuns: the stop-epoch fence (admission-pg.ts:1062-1064);
 * - inputRun: idempotency_key = 'session-input:' || inputId (pg.ts:1080);
 * - hasOpenDelegations: pg.ts:2043's d-side predicate.
 *
 * Two documented deltas, both narrower than PG on purpose:
 * 1. tryAdoptExecution is DELIBERATELY ABSENT (the interface blesses absence
 *    as "never adopt"). The sessions table has no execution_scope column on
 *    SQLite — every session row this owner can see is local by construction
 *    (delegation-sqlite.ts header ruling) — so ownsExecution is an existence
 *    probe and the PG adoption UPDATE (stamping execution_scope, guarded by
 *    the idle checks at admission-pg.ts:570-581) has nothing to flip here.
 * 2. clearAnswerEffects receives only the stopped runIds (the port signature
 *    PG compiles 'session'-vs-'run' scope into). This port clears run-less
 *    questions plus those asked_by_run IN (stopped set); PG's 'session' scope
 *    additionally clears questions asked by runs already outside the live
 *    set. Under-clearing is conservative and self-healing — the recovery pass
 *    owns stragglers through answer_recovery_after.
 */
import type { SessionAdmissionRunPort } from './admission-sqlite.js';
import type { SessionSqlValue, SessionSqliteDatabase } from './sqlite.js';

const LIVE_ROOT_SQL = `run_role IN ('root', 'continuation') AND parent_run_id IS NULL
     AND status IN ('pending', 'running', 'canceling')`;

const LIVE_STATUS_SQL = `status IN ('pending', 'running', 'canceling')`;

type Row = Record<string, SessionSqlValue>;
const text = (value: SessionSqlValue | undefined): string => String(value ?? '');

export class SqliteAdmissionRunPort implements SessionAdmissionRunPort {
  constructor(private readonly database: SessionSqliteDatabase) {}

  async ownsExecution(tenantId: string, sessionId: string): Promise<boolean> {
    // keeco_owns_execution(s.execution_scope) on PG; vacuous on SQLite — a
    // session row this owner can see IS local execution.
    const row = (
      await this.database.query('SELECT 1 FROM sessions WHERE id=? AND tenant_id=? LIMIT 1', [
        sessionId,
        tenantId
      ])
    ).rows[0];
    return Boolean(row);
  }

  async liveRootExists(tenantId: string, sessionId: string): Promise<boolean> {
    const row = (
      await this.database.query(
        `SELECT 1 FROM agent_runs WHERE session_id = ? AND tenant_id = ? AND ${LIVE_ROOT_SQL} LIMIT 1`,
        [sessionId, tenantId]
      )
    ).rows[0];
    return Boolean(row);
  }

  async targetRun(
    tenantId: string,
    runId: string
  ): Promise<{ sessionId: string; status: string } | null> {
    const row = (
      await this.database.query(
        'SELECT session_id, status FROM agent_runs WHERE id = ? AND tenant_id = ?',
        [runId, tenantId]
      )
    ).rows[0];
    if (!row) return null;
    return { sessionId: text(row['session_id']), status: text(row['status']) };
  }

  async liveRunIds(
    tenantId: string,
    sessionId: string,
    scope: 'session' | 'run'
  ): Promise<string[]> {
    // PG admission-pg.ts:239-246, verbatim: the 'session' seed takes every
    // live run; the 'run' seed takes the live mainline root and the UNION
    // recurses into live children (UNION, not UNION ALL — a diamond in the
    // parent graph must not list a run twice).
    const result = await this.database.query(
      `WITH RECURSIVE tree AS (
         SELECT id FROM agent_runs WHERE session_id = ? AND tenant_id = ?
           AND ${LIVE_STATUS_SQL}
           AND (? = 'session' OR (run_role IN ('root','continuation') AND parent_run_id IS NULL))
         UNION
         SELECT child.id FROM agent_runs child JOIN tree ON child.parent_run_id = tree.id
           WHERE child.session_id = ? AND child.tenant_id = ? AND child.${LIVE_STATUS_SQL}
       ) SELECT id FROM tree ORDER BY id`,
      [sessionId, tenantId, scope, sessionId, tenantId]
    );
    return (result.rows as Row[]).map((row) => text(row['id']));
  }

  async latestMainlineStatus(tenantId: string, sessionId: string): Promise<string | null> {
    const row = (
      await this.database.query(
        `SELECT status FROM agent_runs WHERE session_id = ? AND tenant_id = ?
           AND run_role IN ('root','continuation') AND parent_run_id IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [sessionId, tenantId]
      )
    ).rows[0];
    return row ? text(row['status']) : null;
  }

  async liveRootRun(
    tenantId: string,
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const row = (
      await this.database.query(
        `SELECT id, status FROM agent_runs WHERE session_id = ? AND tenant_id = ? AND ${LIVE_ROOT_SQL}
         ORDER BY created_at DESC LIMIT 1`,
        [sessionId, tenantId]
      )
    ).rows[0];
    return row ? { runId: text(row['id']), status: text(row['status']) } : null;
  }

  async mainlineRun(
    tenantId: string,
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const row = (
      await this.database.query(
        `SELECT id, status FROM agent_runs WHERE session_id = ? AND tenant_id = ?
           AND run_role IN ('root','continuation') AND parent_run_id IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [sessionId, tenantId]
      )
    ).rows[0];
    return row ? { runId: text(row['id']), status: text(row['status']) } : null;
  }

  async liveRuns(tenantId: string, sessionId: string, beforeStopEpoch?: number): Promise<string[]> {
    // The stop-epoch fence (PG admission-pg.ts:1062-1064): runs sealed at an
    // epoch at-or-after the caller's fence were already accounted to a later
    // stop; NULL-epoch runs predate fencing and always count.
    const result = await this.database.query(
      `SELECT id FROM agent_runs WHERE session_id = ? AND tenant_id = ?
         AND ${LIVE_STATUS_SQL}
         AND (? IS NULL OR session_stop_epoch IS NULL OR session_stop_epoch < ?)`,
      [sessionId, tenantId, beforeStopEpoch ?? null, beforeStopEpoch ?? null]
    );
    return (result.rows as Row[]).map((row) => text(row['id']));
  }

  async inputRun(
    tenantId: string,
    sessionId: string,
    inputId: string
  ): Promise<{ runId: string; status: string } | null> {
    const row = (
      await this.database.query(
        `SELECT id, status FROM agent_runs WHERE tenant_id = ? AND session_id = ?
           AND idempotency_key = 'session-input:' || ?`,
        [tenantId, sessionId, inputId]
      )
    ).rows[0];
    return row ? { runId: text(row['id']), status: text(row['status']) } : null;
  }

  async sessionHasLiveRuns(tenantId: string, sessionId: string): Promise<boolean> {
    const row = (
      await this.database.query(
        `SELECT 1 FROM agent_runs WHERE tenant_id = ? AND session_id = ? AND ${LIVE_STATUS_SQL} LIMIT 1`,
        [tenantId, sessionId]
      )
    ).rows[0];
    return Boolean(row);
  }
  async scanLiveSessionIds(afterSessionId: string, limit: number): Promise<string[]> {
    return (
      await this.database.query(
        `SELECT DISTINCT session_id FROM agent_runs WHERE session_id>? AND ${LIVE_STATUS_SQL} ORDER BY session_id LIMIT ?`,
        [afterSessionId, limit]
      )
    ).rows.map((row) => text(row['session_id']));
  }

  async hasOpenDelegations(tenantId: string, sessionId: string): Promise<boolean> {
    // pg.ts:2043's d-side: an open delegation blocks the local scheduler only
    // when THIS owner executes it — a delegation stamped with a REMOTE
    // execution_scope belongs to the target-side inbox (the sessions-side
    // keeco_owns_execution join is vacuous on SQLite: no column).
    const row = (
      await this.database.query(
        `SELECT 1 FROM session_delegations WHERE tenant_id = ? AND session_id = ?
           AND state IN ('pending','dispatched') AND execution_scope IS NULL LIMIT 1`,
        [tenantId, sessionId]
      )
    ).rows[0];
    return Boolean(row);
  }

  async endStoppedQuestions(
    tenantId: string,
    sessionId: string,
    runIds: readonly string[]
  ): Promise<void> {
    // A stop ends the questions its runs asked. They stay unanswered records, but
    // must not hold the queue or report the session as waiting for an answer.
    await this.database.query(
      `UPDATE session_questions SET blocking='none'
       WHERE tenant_id = ? AND session_id = ? AND status = 'asked'
         AND (asked_by_run IS NULL${
           runIds.length > 0 ? ` OR asked_by_run IN (${runIds.map(() => '?').join(',')})` : ''
         })`,
      [tenantId, sessionId, ...runIds]
    );
  }

  async clearAnswerEffects(
    tenantId: string,
    sessionId: string,
    runIds: readonly string[]
  ): Promise<void> {
    // PG admission-pg.ts:250-256's SET, scoped to the port's signature: the
    // stopped set plus run-less questions; follow-up inputs already bound
    // (follow_up_input_id) keep their effects — only unbound ones drop.
    await this.database.query(
      `UPDATE session_questions SET answer_effects_pending = 0, follow_up_requested = 0,
         answer_recovery_after = NULL
       WHERE tenant_id = ? AND session_id = ? AND follow_up_input_id IS NULL
         AND (asked_by_run IS NULL${
           runIds.length > 0 ? ` OR asked_by_run IN (${runIds.map(() => '?').join(',')})` : ''
         })`,
      [tenantId, sessionId, ...runIds]
    );
  }
}
