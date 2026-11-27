import { planScheduleEdit, shouldStopRuns } from './schedule-edit.js';
import type { AutomationStore } from './store-port.js';
import { newEntityId } from '@keeco/ids';
import { pgTransaction } from '@keeco/storage';
import type { Pool, PoolClient } from 'pg';
import { nextOccurrence, normalizeSchedule } from './contracts/schedule.js';
import {
  automationSessionProjection,
  assertAutomationDefinition,
  actorSchema,
  applyCommand,
  commandSchema,
  definitionDigest,
  definitionSchema,
  definitionOf,
  digest,
  AutomationError,
  type AutomationWriteGuard,
  type AutomationActor,
  type AutomationRun,
  type AutomationTask,
  type AutomationWork,
  type TaskCommand,
  type TaskDefinition
} from './types.js';

interface TaskRow {
  id: string;
  tenant_id: string;
  owner_user_id: string;
  definition: TaskDefinition;
  definition_digest: string;
  version: number;
  enabled: boolean;
  next_due_at: Date | null;
  last_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface RunRow {
  session_id?: string | null;
  pending_interaction?: boolean;
  id: string;
  tenant_id: string;
  owner_user_id: string;
  task_id: string;
  status: AutomationRun['status'];
  scheduled_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  agent_execution_id: string | null;
  reason: string | null;
  created_at: Date;
  input: TaskDefinition;
  prepared: Record<string, unknown> | null;
  fence: string;
  attempts: number;
}
const taskOf = (row: TaskRow): AutomationTask => ({
  ...row.definition,
  id: row.id,
  tenantId: row.tenant_id,
  ownerUserId: row.owner_user_id,
  version: row.version,
  enabled: row.enabled,
  definitionDigest: row.definition_digest,
  nextDueAt: row.next_due_at?.toISOString() ?? null,
  lastRunAt: row.last_run_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString()
});
const runOf = (row: RunRow): AutomationRun => ({
  ...(row.input?.name
    ? { taskName: row.input.name, agentId: row.input.agentId, schedule: row.input.schedule }
    : {}),
  ...(row.session_id
    ? { sessionId: row.session_id, pendingInteraction: row.pending_interaction === true }
    : {}),
  id: row.id,
  tenantId: row.tenant_id,
  ownerUserId: row.owner_user_id,
  taskId: row.task_id,
  status: row.status,
  scheduledAt: row.scheduled_at.toISOString(),
  startedAt: row.started_at?.toISOString() ?? null,
  finishedAt: row.finished_at?.toISOString() ?? null,
  agentExecutionId: row.agent_execution_id,
  reason: row.reason,
  createdAt: row.created_at.toISOString()
});
const missing = () =>
  new AutomationError('automation_task_not_found', 404, 'Automation task not found.');
const conflict = () =>
  new AutomationError(
    'automation_idempotency_conflict',
    409,
    'Write key already used for a different request.'
  );
const boundedLimit = (value: number) =>
  Number.isFinite(value) ? Math.min(200, Math.max(1, Math.floor(value))) : 50;
const id = (_prefix: string) => newEntityId();

export type { AutomationStore } from './store-port.js';

/** PostgreSQL transactions own the occurrence snapshot and its lease on server deployments. */
export class PgAutomationStore implements AutomationStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => Date = () => new Date()
  ) {}

  async sessionMetadata(actor: AutomationActor, sessionIds: readonly string[]) {
    if (!sessionIds.length) return {};
    const { rows } = await this.pool.query(
      `SELECT s.id,s.title,s.title_source,r.scheduled_at, r.input->>'name' AS task_name,
              r.prepared->'submission'->>'prompt' AS entry_prompt
         FROM sessions s JOIN session_aliases a ON a.session_id=s.id AND a.tenant_id=s.tenant_id
         JOIN automation_runs r ON r.tenant_id=a.tenant_id AND r.id=a.source_id
         WHERE a.source_kind='agent-execution' AND r.owner_user_id=$2 AND r.tenant_id=$1 AND s.id=ANY($3::text[])`,
      [actor.tenantId, actor.userId, sessionIds]
    );
    return Object.fromEntries(
      rows.map((row) => [
        String(row.id),
        automationSessionProjection({
          title: String(row.title),
          title_source: row.title_source == null ? null : String(row.title_source),
          task_name: String(row.task_name),
          scheduled_at: new Date(row.scheduled_at).toISOString(),
          entry_prompt: row.entry_prompt == null ? null : String(row.entry_prompt)
        })
      ])
    );
  }
  private async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private async read(
    client: Pool | PoolClient,
    actor: AutomationActor,
    taskId: string,
    lock = false,
    includeDeleted = false
  ): Promise<AutomationTask> {
    const result = await client.query<TaskRow>(
      `SELECT * FROM automation_tasks WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3 ${includeDeleted ? '' : 'AND deleted_at IS NULL'}${lock ? ' FOR UPDATE' : ''}`,
      [actor.tenantId, actor.userId, taskId]
    );
    if (!result.rows[0]) throw missing();
    return taskOf(result.rows[0]);
  }
  get(actor: AutomationActor, taskId: string): Promise<AutomationTask> {
    return this.read(this.pool, actorSchema.parse(actor), taskId);
  }
  async list(actor: AutomationActor, limit = 50, includePaused = true): Promise<AutomationTask[]> {
    actor = actorSchema.parse(actor);
    const result = await this.pool.query<TaskRow>(
      'SELECT * FROM automation_tasks WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL AND ($3 OR enabled) ORDER BY created_at DESC,id DESC LIMIT $4',
      [actor.tenantId, actor.userId, includePaused, boundedLimit(limit)]
    );
    return result.rows.map(taskOf);
  }
  async findWrite(actor: AutomationActor, key: string): Promise<AutomationTask | null> {
    actor = actorSchema.parse(actor);
    if (!key.trim())
      throw new AutomationError('automation_write_key_required', 400, 'A write key is required.');
    const receipt = await this.pool.query<{ task_id: string }>(
      'SELECT task_id FROM automation_write_receipts WHERE tenant_id=$1 AND owner_user_id=$2 AND idempotency_key=$3',
      [actor.tenantId, actor.userId, key.trim()]
    );
    return receipt.rows[0] ? this.get(actor, receipt.rows[0].task_id) : null;
  }

  /** Legacy expectedVersion is deprecated: patches apply to the latest locked row. */
  async write(
    actor: AutomationActor,
    input: TaskCommand,
    taskId?: string,
    guard?: AutomationWriteGuard
  ): Promise<AutomationTask> {
    actor = actorSchema.parse(actor);
    const command = commandSchema.parse(input);
    const key = command.idempotencyKey;
    const request =
      taskId && command.patchFields
        ? {
            patch: Object.fromEntries(
              [...new Set(command.patchFields)]
                .sort()
                .map((field) => [
                  field,
                  field === 'schedule'
                    ? normalizeSchedule(command[field])
                    : definitionSchema.shape[field].parse(command[field])
                ])
            )
          }
        : applyCommand(command);
    // Request identity is independent of the current row; retries remain replayable after edits.
    const requestDigest = digest({
      actor,
      operation: taskId ? 'update' : 'create',
      taskId,
      request,
      expectedDefinitionDigest: command.expectedDefinitionDigest
    });
    return pgTransaction(this.pool, async (client) => {
      if (key) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          JSON.stringify(['automation-write', actor, key])
        ]);
        const receipts = await client.query<{ request_digest: string; task_id: string }>(
          'SELECT request_digest,task_id FROM automation_write_receipts WHERE tenant_id=$1 AND owner_user_id=$2 AND idempotency_key=$3',
          [actor.tenantId, actor.userId, key]
        );
        if (receipts.rows[0]) {
          if (receipts.rows[0].request_digest !== requestDigest) throw conflict();
          return this.read(client, actor, receipts.rows[0].task_id);
        }
      }
      const current = taskId ? await this.read(client, actor, taskId, true) : undefined;
      if (current) assertAutomationDefinition(current, command.expectedDefinitionDigest);
      const definition = applyCommand(command, current);
      const now = this.now();
      const { next, reset, snapshot } = planScheduleEdit(current, definition, now);
      definition.enabled =
        definition.enabled && (next !== null || definition.schedule.kind === 'change');
      const definitionHash = definitionDigest(actor, definition);
      const task = taskId ?? id('auto');
      const commit = async () => {
        const result = current
          ? await client.query<TaskRow>(
              `UPDATE automation_tasks SET definition=$2,definition_digest=$3,enabled=$4,next_due_at=$5,updated_at=$6,version=version+1 WHERE id=$1 RETURNING *`,
              [task, JSON.stringify(definition), definitionHash, definition.enabled, next, now]
            )
          : await client.query<TaskRow>(
              `INSERT INTO automation_tasks(id,tenant_id,owner_user_id,definition,definition_digest,enabled,next_due_at,created_at,updated_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING *`,
              [
                task,
                actor.tenantId,
                actor.userId,
                JSON.stringify(definition),
                definitionHash,
                definition.enabled,
                next,
                now
              ]
            );
        if (current && reset)
          await client.query('DELETE FROM automation_catchup_inputs WHERE task_id=$1', [task]);
        if (snapshot)
          await client.query(
            'INSERT INTO automation_catchup_inputs(task_id,through_at,input) VALUES($1,$2,$3) ON CONFLICT(task_id,through_at) DO NOTHING',
            [task, snapshot.through, JSON.stringify(snapshot.input)]
          );
        const saved = taskOf(result.rows[0]!);
        if (shouldStopRuns(saved, command))
          await this.skipUnclaimed(client, task, now, 'task_paused');
        if (key)
          await client.query(
            'INSERT INTO automation_write_receipts(tenant_id,owner_user_id,idempotency_key,request_digest,task_id) VALUES($1,$2,$3,$4,$5)',
            [actor.tenantId, actor.userId, key, requestDigest, task]
          );
        return saved;
      };
      return guard ? guard(commit) : commit();
    });
  }

  private async skipUnclaimed(
    client: PoolClient,
    taskId: string,
    now: Date,
    reason: string
  ): Promise<void> {
    // Claimed work may have reached the execution authority before its acknowledgment was lost.
    // Keep it recoverable; pausing never pretends that an already admitted execution was canceled.
    await client.query(
      `UPDATE automation_runs SET status='skipped',reason=$3,finished_at=$2 WHERE task_id=$1 AND status='pending' AND attempts=0`,
      [taskId, now, reason]
    );
  }
  /**
   * B08: in-flight admitted occurrences of one task (running and already
   * handed to the execution authority). Pause/delete propagates cancellation
   * to exactly these; pending unclaimed work is skipped separately inside the
   * write transaction.
   */
  async inFlight(actor: AutomationActor, taskId: string): Promise<AutomationRun[]> {
    actor = actorSchema.parse(actor);
    const result = await this.pool.query<RunRow>(
      `SELECT * FROM automation_runs WHERE tenant_id=$1 AND owner_user_id=$2 AND task_id=$3 AND status='running' AND agent_execution_id IS NOT NULL ORDER BY scheduled_at,id`,
      [actor.tenantId, actor.userId, taskId]
    );
    return result.rows.map(runOf);
  }

  /**
   * B08: settle a cancel-propagated occurrence WITHOUT taking over a lease. A
   * live lease-holding worker keeps ownership and settles through its own
   * outcome()→finish() after the ledger cancel converges; this maintenance
   * settle lands only when the run is unleased or its lease expired, so it
   * never steals an active worker's fence. The status CAS keeps it
   * exactly-once against a concurrent finish.
   */
  async settleCanceling(runId: string, reason: string): Promise<boolean> {
    if (reason && reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    const now = this.now();
    const result = await this.pool.query(
      `UPDATE automation_runs SET status='failed',reason=$2,finished_at=$3,lease_until=NULL
       WHERE id=$1 AND status='running' AND (lease_until IS NULL OR lease_until<=$3)`,
      [runId, reason, now]
    );
    return result.rowCount === 1;
  }

  async setEnabled(
    actor: AutomationActor,
    taskId: string,
    enabled: boolean
  ): Promise<AutomationTask> {
    return this.write(actor, { enabled, patchFields: ['enabled'] }, taskId);
  }
  async delete(
    actor: AutomationActor,
    taskId: string,
    expectedDefinitionDigest?: string
  ): Promise<void> {
    actor = actorSchema.parse(actor);
    await this.transaction(async (client) => {
      const current = await this.read(client, actor, taskId, true, true);
      assertAutomationDefinition(current, expectedDefinitionDigest);
      const now = this.now();
      await client.query(
        'UPDATE automation_tasks SET deleted_at=$2,updated_at=$2,enabled=false,next_due_at=NULL,version=version+1 WHERE id=$1',
        [taskId, now]
      );
      await client.query('DELETE FROM automation_catchup_inputs WHERE task_id=$1', [taskId]);
      await this.skipUnclaimed(client, taskId, now, 'task_deleted');
    });
  }
  async listRuns(
    actor: AutomationActor,
    taskId?: string,
    limit = 50,
    runId?: string
  ): Promise<AutomationRun[]> {
    actor = actorSchema.parse(actor);
    const result = await this.pool.query<RunRow>(
      `SELECT r.*, a.session_id,
        (r.status IN ('pending','running') AND (EXISTS (SELECT 1 FROM session_questions q WHERE q.tenant_id=r.tenant_id AND q.session_id=a.session_id AND q.status='asked')
         OR EXISTS (SELECT 1 FROM agent_run_tool_approvals p JOIN agent_runs n ON n.id=p.run_id
           WHERE n.tenant_id=r.tenant_id AND n.session_id=a.session_id AND p.status='pending' AND p.expires_at>now())
         OR EXISTS (SELECT 1 FROM agent_calls c JOIN agent_runs n ON n.id=c.run_id
           WHERE n.tenant_id=r.tenant_id AND n.session_id=a.session_id AND c.approval->>'status'='pending'))) AS pending_interaction
        FROM automation_runs r LEFT JOIN session_aliases a ON a.tenant_id=r.tenant_id
          AND a.source_kind='agent-execution' AND a.source_id=r.id
        WHERE r.tenant_id=$1 AND r.owner_user_id=$2 AND ($3::text IS NULL OR r.task_id=$3)
          AND ($5::text IS NULL OR r.id=$5)
        ORDER BY r.created_at DESC,r.id DESC LIMIT $4`,
      [actor.tenantId, actor.userId, taskId ?? null, boundedLimit(limit), runId ?? null]
    );
    return result.rows.map(runOf);
  }

  /** Select, snapshot the occurrence, and advance the schedule in the same transaction.
   * One occurrence per selected task per pass gives other due tasks a turn during catch-up.
   */
  async materializeDue(limit = 50): Promise<number> {
    return this.transaction(async (client) => {
      const now = this.now();
      const due = await client.query<TaskRow>(
        `SELECT * FROM automation_tasks WHERE keeco_owns_execution(execution_scope) AND enabled AND deleted_at IS NULL AND next_due_at <= $1 ORDER BY next_due_at,id LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [now, boundedLimit(limit)]
      );
      for (const row of due.rows) {
        const task = taskOf(row);
        const scheduled = row.next_due_at!;
        const next = nextOccurrence(task.schedule, scheduled);
        const snapshot = (
          await client.query<{ through_at: Date; input: TaskDefinition }>(
            'SELECT through_at,input FROM automation_catchup_inputs WHERE task_id=$1 AND through_at>=$2 ORDER BY through_at LIMIT 1',
            [task.id, scheduled]
          )
        ).rows[0];
        await client.query(
          `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,available_at,created_at)
           VALUES($1,$2,$3,$4,'pending',$5,$6,$7,$7)`,
          [
            id('autrun'),
            task.tenantId,
            task.ownerUserId,
            task.id,
            scheduled,
            JSON.stringify(snapshot?.input ?? definitionOf(task)),
            now
          ]
        );
        await client.query(
          `UPDATE automation_tasks SET next_due_at=$2,last_run_at=$3,enabled=$4,updated_at=$5,version=version+1 WHERE id=$1`,
          [task.id, next, scheduled, next !== null, now]
        );
        if (snapshot && (!next || next > snapshot.through_at))
          await client.query(
            'DELETE FROM automation_catchup_inputs WHERE task_id=$1 AND through_at=$2',
            [task.id, snapshot.through_at]
          );
      }
      return due.rowCount ?? 0;
    });
  }
  async watched(limit = 200, afterId = ''): Promise<AutomationTask[]> {
    return (
      await this.pool.query<TaskRow>(
        `SELECT * FROM automation_tasks WHERE keeco_owns_execution(execution_scope) AND enabled AND deleted_at IS NULL AND definition->'schedule'->>'kind'='change' AND id>$2 ORDER BY id LIMIT $1`,
        [boundedLimit(limit), afterId]
      )
    ).rows.map(taskOf);
  }
  async observeChange(observed: AutomationTask, cursor: string): Promise<boolean> {
    return this.transaction(async (client) => {
      const row = (
        await client.query<TaskRow>(
          'SELECT * FROM automation_tasks WHERE id=$1 AND tenant_id=$2 AND owner_user_id=$3 AND deleted_at IS NULL AND keeco_owns_execution(execution_scope) FOR UPDATE',
          [observed.id, observed.tenantId, observed.ownerUserId]
        )
      ).rows[0];
      if (!row || !row.enabled || row.version !== observed.version) return false;
      const task = taskOf(row);
      if (task.schedule.kind !== 'change') return false;
      const prior = (
        await client.query('SELECT * FROM automation_change_cursors WHERE task_id=$1', [task.id])
      ).rows[0];
      const sourceDigest = digest({
        source: task.schedule.source,
        resource: task.schedule.resource
      });
      const before =
        prior?.definition_digest === sourceDigest
          ? String(prior.cursor)
          : task.schedule.initialCursor;
      if (before === cursor) return false;
      if (
        (
          await client.query(
            "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status IN ('pending','running') LIMIT 1",
            [task.id]
          )
        ).rows.length
      )
        return false;
      const now = this.now();
      await client.query(
        'INSERT INTO automation_change_cursors VALUES($1,$2,$3) ON CONFLICT(task_id) DO UPDATE SET definition_digest=excluded.definition_digest,cursor=excluded.cursor',
        [task.id, sourceDigest, cursor]
      );
      if (before !== undefined)
        await client.query(
          `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,available_at,created_at,reason) VALUES($1,$2,$3,$4,'pending',$5,$6,$5,$5,'source_changed')`,
          [
            newEntityId(),
            task.tenantId,
            task.ownerUserId,
            task.id,
            now,
            JSON.stringify(definitionOf(task))
          ]
        );
      return before !== undefined;
    });
  }

  async claim(leaseMs = 120_000): Promise<AutomationWork | null> {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 600_000)
      throw new Error('Invalid automation lease');
    const now = this.now();
    const result = await this.pool.query<RunRow>(
      `WITH candidate AS (
         SELECT id FROM automation_runs WHERE keeco_owns_execution(execution_scope) AND status IN ('pending','running') AND available_at <= $1
         AND (lease_until IS NULL OR lease_until <= $1) ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
       ) UPDATE automation_runs r SET lease_until=$2,fence=fence+1,attempts=attempts+1
         FROM candidate c WHERE r.id=c.id RETURNING r.*`,
      [now, new Date(now.getTime() + leaseMs)]
    );
    const row = result.rows[0];
    return row
      ? {
          run: runOf(row),
          input: row.input,
          prepared: row.prepared,
          fence: row.fence,
          attempts: row.attempts
        }
      : null;
  }
  async savePrepared(work: AutomationWork, prepared: Record<string, unknown>): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE automation_runs SET prepared=$3 WHERE id=$1 AND fence=$2 AND lease_until>$4 AND status='pending'
       AND (prepared IS NULL OR prepared=$3::jsonb)`,
      [work.run.id, work.fence, JSON.stringify(prepared), this.now()]
    );
    return result.rowCount === 1;
  }
  async started(work: AutomationWork, executionId: string): Promise<boolean> {
    if (!executionId.trim()) throw new Error('Execution authority must return a real ID');
    const now = this.now();
    const result = await this.pool.query(
      `UPDATE automation_runs SET status='running',agent_execution_id=$3,started_at=COALESCE(started_at,$4),lease_until=NULL,available_at=$4
       WHERE id=$1 AND fence=$2 AND lease_until>$4 AND status='pending' AND prepared IS NOT NULL`,
      [work.run.id, work.fence, executionId, now]
    );
    return result.rowCount === 1;
  }
  async finish(
    work: AutomationWork,
    status: 'succeeded' | 'failed' | 'skipped',
    reason: string | null = null
  ): Promise<boolean> {
    if (reason && reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    const now = this.now();
    const result = await this.pool.query(
      `UPDATE automation_runs SET status=$3,reason=$4,finished_at=$5,lease_until=NULL
       WHERE id=$1 AND fence=$2 AND lease_until>$5 AND status IN ('pending','running')
       AND ($3 <> 'succeeded' OR (status='running' AND agent_execution_id IS NOT NULL))`,
      [work.run.id, work.fence, status, reason, now]
    );
    return result.rowCount === 1;
  }
  async release(work: AutomationWork, delayMs: number): Promise<boolean> {
    if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 86_400_000)
      throw new Error('Invalid automation retry delay');
    const now = this.now();
    const result = await this.pool.query(
      `UPDATE automation_runs SET lease_until=NULL,available_at=$3 WHERE id=$1 AND fence=$2 AND lease_until>$4 AND status IN ('pending','running')`,
      [work.run.id, work.fence, new Date(now.getTime() + delayMs), now]
    );
    return result.rowCount === 1;
  }
  async nextWorkAt(after?: number): Promise<number | null> {
    const afterDate = after === undefined ? null : new Date(after);
    const [taskRes, runRes] = await Promise.all([
      this.pool.query<{ next_due_at: Date | string | null }>(
        `SELECT MIN(next_due_at) AS next_due_at FROM automation_tasks
         WHERE keeco_owns_execution(execution_scope)
           AND enabled
           AND deleted_at IS NULL
           AND ($1::timestamptz IS NULL OR next_due_at > $1)`,
        [afterDate]
      ),
      this.pool.query<{ available_at: Date | string | null }>(
        `SELECT MIN(GREATEST(available_at, COALESCE(lease_until, available_at))) AS available_at
         FROM automation_runs
         WHERE keeco_owns_execution(execution_scope)
           AND status IN ('pending', 'running')
           AND ($1::timestamptz IS NULL OR GREATEST(available_at, COALESCE(lease_until, available_at)) > $1)`,
        [afterDate]
      )
    ]);
    let earliest: number | null = null;
    for (const raw of [taskRes.rows[0]?.next_due_at, runRes.rows[0]?.available_at]) {
      if (raw == null) continue;
      const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
      if (Number.isFinite(ms)) earliest = earliest === null ? ms : Math.min(earliest, ms);
    }
    return earliest;
  }
}
