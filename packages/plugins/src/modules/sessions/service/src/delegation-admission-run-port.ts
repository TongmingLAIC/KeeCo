import { ownsExecution, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { SessionAdmissionRunPort } from './admission-sqlite.js';

const LIVE_ROOT_SQL = `run_role IN ('root', 'continuation') AND parent_run_id IS NULL
     AND status IN ('pending', 'running', 'canceling')`;

const LIVE_STATUS_SQL = `status IN ('pending', 'running', 'canceling')`;

const text = (value: EngineValue | undefined): string => String(value ?? '');

/**
 * The run facts session admission asks of the run ledger, over any storage
 * engine. Adoption is absent: this port never moves a session onto its host.
 */
export class SqlAdmissionRunPort implements SessionAdmissionRunPort {
  constructor(private readonly engine: StorageEngine) {}

  async ownsExecution(tenantId: string, sessionId: string): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const { rows } = await this.engine.query(
      `SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND ${owned.sql} LIMIT 1`,
      [sessionId, tenantId, ...owned.params]
    );
    return rows.length > 0;
  }

  async liveRootExists(tenantId: string, sessionId: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT 1 FROM agent_runs WHERE session_id = ? AND tenant_id = ? AND ${LIVE_ROOT_SQL} LIMIT 1`,
      [sessionId, tenantId]
    );
    return rows.length > 0;
  }

  async targetRun(
    tenantId: string,
    runId: string
  ): Promise<{ sessionId: string; status: string } | null> {
    const row = (
      await this.engine.query(
        'SELECT session_id, status FROM agent_runs WHERE id = ? AND tenant_id = ?',
        [runId, tenantId]
      )
    ).rows[0];
    return row ? { sessionId: text(row['session_id']), status: text(row['status']) } : null;
  }

  async liveRunIds(
    tenantId: string,
    sessionId: string,
    scope: 'session' | 'run'
  ): Promise<string[]> {
    // 'session' seeds every live run; 'run' seeds the live mainline root and
    // recurses into its live children. UNION lists a diamond's run once.
    const { rows } = await this.engine.query(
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
    return rows.map((row) => text(row['id']));
  }

  async latestMainlineStatus(tenantId: string, sessionId: string): Promise<string | null> {
    return (await this.mainlineRun(tenantId, sessionId))?.status ?? null;
  }

  async liveRootRun(
    tenantId: string,
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const row = (
      await this.engine.query(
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
      await this.engine.query(
        `SELECT id, status FROM agent_runs WHERE session_id = ? AND tenant_id = ?
           AND run_role IN ('root','continuation') AND parent_run_id IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [sessionId, tenantId]
      )
    ).rows[0];
    return row ? { runId: text(row['id']), status: text(row['status']) } : null;
  }

  async liveRuns(tenantId: string, sessionId: string, beforeStopEpoch?: number): Promise<string[]> {
    // A run sealed at or after the fence belongs to a later stop; a run with
    // no epoch predates fencing and always counts.
    const { rows } = await this.engine.query(
      `SELECT id FROM agent_runs WHERE session_id = ? AND tenant_id = ? AND ${LIVE_STATUS_SQL}
         AND (CAST(? AS INTEGER) IS NULL OR session_stop_epoch IS NULL OR session_stop_epoch < ?)`,
      [sessionId, tenantId, beforeStopEpoch ?? null, beforeStopEpoch ?? null]
    );
    return rows.map((row) => text(row['id']));
  }

  async inputRun(
    tenantId: string,
    sessionId: string,
    inputId: string
  ): Promise<{ runId: string; status: string } | null> {
    const row = (
      await this.engine.query(
        `SELECT id, status FROM agent_runs WHERE tenant_id = ? AND session_id = ? AND idempotency_key = ?`,
        [tenantId, sessionId, `session-input:${inputId}`]
      )
    ).rows[0];
    return row ? { runId: text(row['id']), status: text(row['status']) } : null;
  }

  async sessionHasLiveRuns(tenantId: string, sessionId: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT 1 FROM agent_runs WHERE tenant_id = ? AND session_id = ? AND ${LIVE_STATUS_SQL} LIMIT 1`,
      [tenantId, sessionId]
    );
    return rows.length > 0;
  }

  async scanLiveSessionIds(afterSessionId: string, limit: number): Promise<string[]> {
    const { rows } = await this.engine.query(
      `SELECT DISTINCT session_id FROM agent_runs WHERE session_id > ? AND ${LIVE_STATUS_SQL}
       ORDER BY session_id LIMIT ?`,
      [afterSessionId, limit]
    );
    return rows.map((row) => text(row['session_id']));
  }

  async hasOpenDelegations(tenantId: string, sessionId: string): Promise<boolean> {
    // A delegation another host executes belongs to that host's inbox.
    const owned = ownsExecution(this.engine, 'execution_scope');
    const { rows } = await this.engine.query(
      `SELECT 1 FROM session_delegations WHERE tenant_id = ? AND session_id = ?
         AND state IN ('pending','dispatched') AND ${owned.sql} LIMIT 1`,
      [tenantId, sessionId, ...owned.params]
    );
    return rows.length > 0;
  }
}
