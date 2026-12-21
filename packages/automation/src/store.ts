import { planScheduleEdit, shouldStopRuns } from './schedule-edit.js';
import type { AutomationStore, AutomationTaskFilter } from './store-port.js';
import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  ownsExecution,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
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
  type AutomationSessionMetadata,
  type AutomationWriteGuard,
  type AutomationActor,
  type AutomationRun,
  type AutomationTask,
  type AutomationWork,
  type TaskCommand,
  type TaskDefinition
} from './types.js';

export type { AutomationStore } from './store-port.js';

export const automationTasksTable = defineTable({
  name: 'automation_tasks',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    definition: { type: 'json' },
    definition_digest: { type: 'text' },
    version: { type: 'integer' },
    enabled: { type: 'boolean' },
    next_due_at: { type: 'timestamp', nullable: true },
    last_run_at: { type: 'timestamp', nullable: true },
    deleted_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    execution_scope: { type: 'text', nullable: true },
    agent_id: { type: 'text', nullable: true },
    target_session_id: { type: 'text', nullable: true },
    schedule_kind: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'owner_user_id', 'id']]
});

export const automationRunsTable = defineTable({
  name: 'automation_runs',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    task_id: { type: 'text' },
    status: { type: 'text' },
    scheduled_at: { type: 'timestamp' },
    input: { type: 'json' },
    prepared: { type: 'json', nullable: true },
    agent_execution_id: { type: 'text', nullable: true },
    reason: { type: 'text', nullable: true },
    fence: { type: 'integer' },
    attempts: { type: 'integer' },
    lease_until: { type: 'timestamp', nullable: true },
    available_at: { type: 'timestamp' },
    started_at: { type: 'timestamp', nullable: true },
    finished_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    execution_scope: { type: 'text', nullable: true }
  },
  unique: [['task_id', 'scheduled_at']]
});

export const automationWriteReceiptsTable = defineTable({
  name: 'automation_write_receipts',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    idempotency_key: { type: 'text' },
    request_digest: { type: 'text' },
    task_id: { type: 'text' }
  },
  unique: [['tenant_id', 'owner_user_id', 'idempotency_key']]
});

export const automationChangeCursorsTable = defineTable({
  name: 'automation_change_cursors',
  columns: {
    task_id: { type: 'text', primaryKey: true },
    definition_digest: { type: 'text' },
    cursor: { type: 'text' }
  }
});

export const automationCatchupInputsTable = defineTable({
  name: 'automation_catchup_inputs',
  columns: {
    task_id: { type: 'text' },
    through_at: { type: 'timestamp' },
    input: { type: 'json' }
  },
  unique: [['task_id', 'through_at']]
});

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;
export type AutomationRunProjection = (
  run: AutomationRun
) => Promise<Pick<AutomationRun, 'sessionId' | 'pendingInteraction'>>;

const text = (value: EngineValue | undefined) => (value == null ? null : String(value));
const json = <T>(value: EngineValue | undefined): T => JSON.parse(String(value)) as T;

const taskOf = (row: Row): AutomationTask => ({
  ...json<TaskDefinition>(row['definition']),
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  ownerUserId: String(row['owner_user_id']),
  version: Number(row['version']),
  enabled: Number(row['enabled']) === 1,
  definitionDigest: String(row['definition_digest']),
  nextDueAt: text(row['next_due_at']),
  lastRunAt: text(row['last_run_at']),
  createdAt: String(row['created_at']),
  updatedAt: String(row['updated_at'])
});
const runOf = (row: Row): AutomationRun => {
  const input = json<TaskDefinition>(row['input']);
  return {
    ...(input?.name
      ? { taskName: input.name, agentId: input.agentId, schedule: input.schedule }
      : {}),
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    ownerUserId: String(row['owner_user_id']),
    taskId: String(row['task_id']),
    status: String(row['status']) as AutomationRun['status'],
    scheduledAt: String(row['scheduled_at']),
    startedAt: text(row['started_at']),
    finishedAt: text(row['finished_at']),
    agentExecutionId: text(row['agent_execution_id']),
    reason: text(row['reason']),
    createdAt: String(row['created_at'])
  };
};
const workOf = (row: Row): AutomationWork => ({
  run: runOf(row),
  input: json<TaskDefinition>(row['input']),
  prepared: row['prepared'] == null ? null : json<Record<string, unknown>>(row['prepared']),
  fence: String(row['fence']),
  attempts: Number(row['attempts'])
});
/** The columns the store filters on, derived from the definition they mirror. */
const definitionColumns = (definition: TaskDefinition): EngineValue[] => [
  typeof definition.agentId === 'string' ? definition.agentId : null,
  typeof definition.targetSessionId === 'string' ? definition.targetSessionId : null,
  definition.schedule.kind
];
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
const fenceOf = (work: AutomationWork) => {
  const fence = Number(work.fence);
  return /^\d+$/.test(work.fence) && Number.isSafeInteger(fence) ? fence : null;
};
const ACTIVE = "status IN ('pending','running')";
const CLAIM_CANDIDATES = 8;

/** Durable tasks, occurrence snapshots and leases. Timers only wake the dispatcher. */
export class SqlAutomationStore implements AutomationStore {
  private readonly now: () => Date;
  private readonly project: AutomationRunProjection | undefined;

  constructor(
    private readonly engine: StorageEngine,
    options: { now?: () => Date; project?: AutomationRunProjection } = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.project = options.project;
  }

  private owns(column = 'execution_scope') {
    return ownsExecution(this.engine, column);
  }

  async sessionMetadata(
    actor: AutomationActor,
    sessionIds: readonly string[]
  ): Promise<Record<string, AutomationSessionMetadata>> {
    if (!sessionIds.length) return {};
    const { rows } = await this.engine.query(
      `SELECT s.id,s.title,s.title_source,r.task_id,r.scheduled_at,r.input,r.prepared
         FROM sessions s JOIN session_aliases a ON a.session_id=s.id AND a.tenant_id=s.tenant_id
         JOIN automation_runs r ON r.tenant_id=a.tenant_id AND r.id=a.source_id
        WHERE a.source_kind='agent-execution' AND r.tenant_id=? AND r.owner_user_id=?
          AND s.id IN (${sessionIds.map(() => '?').join(',')})`,
      [actor.tenantId, actor.userId, ...sessionIds]
    );
    return Object.fromEntries(
      rows.map((row) => {
        const input = json<Partial<TaskDefinition> | null>(row['input']);
        const prepared =
          row['prepared'] == null
            ? null
            : json<{ submission?: { prompt?: unknown } } | null>(row['prepared']);
        const scheduledAt = String(row['scheduled_at']);
        const prompt = prepared?.submission?.prompt;
        const scheduledTaskId = String(row['task_id']);
        return [
          String(row['id']),
          typeof input?.name !== 'string'
            ? { scheduledTask: true as const, scheduledAt, scheduledTaskId }
            : {
                ...automationSessionProjection({
                  title: String(row['title']),
                  title_source: text(row['title_source']),
                  task_name: input.name,
                  scheduled_at: scheduledAt,
                  entry_prompt: typeof prompt === 'string' ? prompt : null
                }),
                scheduledTaskId,
                scheduledTaskName: input.name
              }
        ];
      })
    );
  }

  private async readRow(
    db: Reader,
    actor: AutomationActor,
    taskId: string,
    includeDeleted = false
  ): Promise<Row> {
    const row = (
      await db.query(
        `SELECT * FROM automation_tasks WHERE tenant_id=? AND owner_user_id=? AND id=?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
        [actor.tenantId, actor.userId, taskId]
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }
  /** Writes the owner's task row first, so every other writer of it waits until this transaction ends. */
  private async hold(tx: StorageTransaction, actor: AutomationActor, taskId: string) {
    const { changes } = await tx.query(
      'UPDATE automation_tasks SET version=version WHERE id=? AND tenant_id=? AND owner_user_id=?',
      [taskId, actor.tenantId, actor.userId]
    );
    if (changes !== 1) throw missing();
  }

  async get(actor: AutomationActor, taskId: string): Promise<AutomationTask> {
    return taskOf(await this.readRow(this.engine, actorSchema.parse(actor), taskId));
  }
  async list(
    actor: AutomationActor,
    limit = 50,
    includePaused = true,
    filter?: AutomationTaskFilter
  ): Promise<AutomationTask[]> {
    actor = actorSchema.parse(actor);
    const { rows } = await this.engine.query(
      `SELECT * FROM automation_tasks WHERE tenant_id=? AND owner_user_id=? AND deleted_at IS NULL
        ${includePaused ? '' : 'AND enabled'}
        ${filter ? 'AND agent_id=? AND target_session_id=?' : ''}
        ORDER BY created_at DESC,id DESC LIMIT ?`,
      [
        actor.tenantId,
        actor.userId,
        ...(filter ? [filter.agentId, filter.targetSessionId] : []),
        boundedLimit(limit)
      ]
    );
    return rows.map(taskOf);
  }
  async findWrite(actor: AutomationActor, key: string): Promise<AutomationTask | null> {
    actor = actorSchema.parse(actor);
    if (!key.trim())
      throw new AutomationError('automation_write_key_required', 400, 'A write key is required.');
    const receipt = (
      await this.engine.query(
        'SELECT task_id FROM automation_write_receipts WHERE tenant_id=? AND owner_user_id=? AND idempotency_key=?',
        [actor.tenantId, actor.userId, key.trim()]
      )
    ).rows[0];
    return receipt ? this.get(actor, String(receipt['task_id'])) : null;
  }

  /** Legacy expectedVersion is deprecated: patches apply to the latest held row. */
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
    const replay = async (db: Reader) => {
      const receipt = (
        await db.query(
          'SELECT request_digest,task_id FROM automation_write_receipts WHERE tenant_id=? AND owner_user_id=? AND idempotency_key=?',
          [actor.tenantId, actor.userId, key!]
        )
      ).rows[0];
      if (!receipt) return null;
      if (receipt['request_digest'] !== requestDigest) throw conflict();
      return taskOf(await this.readRow(db, actor, String(receipt['task_id'])));
    };
    // A replay answers from the receipt alone; only a fresh write runs under the guard.
    if (key) {
      const replayed = await replay(this.engine);
      if (replayed) return replayed;
    }
    const commit = () =>
      this.engine.transact(async (tx) => {
        if (key) {
          // The same key as earlier releases' advisory lock, so their writers exclude these.
          await tx.lock(JSON.stringify(['automation-write', actor, key]));
          const replayed = await replay(tx);
          if (replayed) return replayed;
        }
        if (taskId) await this.hold(tx, actor, taskId);
        const current = taskId ? taskOf(await this.readRow(tx, actor, taskId)) : undefined;
        if (current) assertAutomationDefinition(current, command.expectedDefinitionDigest);
        const definition = applyCommand(command, current);
        const now = this.now();
        const nowIso = now.toISOString();
        const { next, reset, snapshot } = planScheduleEdit(current, definition, now);
        definition.enabled =
          definition.enabled && (next !== null || definition.schedule.kind === 'change');
        const id = taskId ?? newEntityId();
        const values: EngineValue[] = [
          JSON.stringify(definition),
          definitionDigest(actor, definition),
          definition.enabled ? 1 : 0,
          next?.toISOString() ?? null,
          ...definitionColumns(definition)
        ];
        const saved = (
          current
            ? await tx.query(
                `UPDATE automation_tasks SET definition=?,definition_digest=?,enabled=?,next_due_at=?,
                   agent_id=?,target_session_id=?,schedule_kind=?,updated_at=?,version=version+1
                 WHERE id=? RETURNING *`,
                [...values, nowIso, id]
              )
            : await tx.query(
                `INSERT INTO automation_tasks(definition,definition_digest,enabled,next_due_at,
                   agent_id,target_session_id,schedule_kind,id,tenant_id,owner_user_id,version,
                   created_at,updated_at,execution_scope)
                 VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?) RETURNING *`,
                [
                  ...values,
                  id,
                  actor.tenantId,
                  actor.userId,
                  nowIso,
                  nowIso,
                  this.engine.executionScope
                ]
              )
        ).rows.map(taskOf)[0]!;
        if (current && reset)
          await tx.query('DELETE FROM automation_catchup_inputs WHERE task_id=?', [id]);
        if (snapshot)
          await tx.query(
            'INSERT INTO automation_catchup_inputs(task_id,through_at,input) VALUES(?,?,?) ON CONFLICT(task_id,through_at) DO NOTHING',
            [id, snapshot.through.toISOString(), JSON.stringify(snapshot.input)]
          );
        if (shouldStopRuns(saved, command)) await this.stopPending(tx, id, nowIso, 'task_paused');
        if (key)
          await tx.query(
            'INSERT INTO automation_write_receipts(tenant_id,owner_user_id,idempotency_key,request_digest,task_id) VALUES(?,?,?,?,?)',
            [actor.tenantId, actor.userId, key, requestDigest, id]
          );
        return saved;
      });
    return guard ? guard(commit) : commit();
  }

  private async stopPending(
    tx: StorageTransaction,
    taskId: string,
    now: string,
    reason: 'task_paused' | 'task_deleted'
  ): Promise<void> {
    // A lost admission receipt still needs lookup. Keep the stop intent on
    // that occurrence even if the user subsequently enables the schedule.
    await tx.query(
      `UPDATE automation_runs SET reason=?,
         status=CASE WHEN attempts=0 THEN 'skipped' ELSE status END,
         finished_at=CASE WHEN attempts=0 THEN ? ELSE finished_at END
       WHERE task_id=? AND status='pending'`,
      [reason, now, taskId]
    );
  }
  /**
   * In-flight admitted occurrences of one task (running and already handed to
   * the execution authority). Pause/delete propagates cancellation to exactly
   * these; pending unclaimed work is skipped inside the write transaction.
   */
  async inFlight(actor: AutomationActor, taskId: string): Promise<AutomationRun[]> {
    actor = actorSchema.parse(actor);
    const { rows } = await this.engine.query(
      `SELECT * FROM automation_runs WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND status='running' AND agent_execution_id IS NOT NULL ORDER BY scheduled_at,id`,
      [actor.tenantId, actor.userId, taskId]
    );
    return rows.map(runOf);
  }

  /**
   * Settles a cancel-propagated occurrence without taking over a lease: it
   * lands only when the run is unleased or its lease expired, so it never
   * steals an active worker's fence, and the status compare keeps it
   * exactly-once against a concurrent finish.
   */
  async settleCanceling(runId: string, reason: string): Promise<boolean> {
    if (reason && reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    const now = this.now().toISOString();
    const { changes } = await this.engine.query(
      `UPDATE automation_runs SET status='failed',reason=?,finished_at=?,lease_until=NULL
       WHERE id=? AND status='running' AND (lease_until IS NULL OR lease_until<=?)`,
      [reason, now, runId, now]
    );
    return changes === 1;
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
    await this.engine.transact(async (tx) => {
      await this.hold(tx, actor, taskId);
      const row = await this.readRow(tx, actor, taskId, true);
      assertAutomationDefinition(taskOf(row), expectedDefinitionDigest);
      if (row['deleted_at'] != null) return;
      const now = this.now().toISOString();
      await tx.query(
        'UPDATE automation_tasks SET deleted_at=?,updated_at=?,enabled=?,next_due_at=NULL,version=version+1 WHERE id=?',
        [now, now, 0, taskId]
      );
      await tx.query('DELETE FROM automation_catchup_inputs WHERE task_id=?', [taskId]);
      await this.stopPending(tx, taskId, now, 'task_deleted');
    });
  }
  async listRuns(
    actor: AutomationActor,
    taskId?: string,
    limit = 50,
    runId?: string
  ): Promise<AutomationRun[]> {
    actor = actorSchema.parse(actor);
    const task = taskId || null;
    const run = runId ?? null;
    const { rows } = await this.engine.query(
      `SELECT * FROM automation_runs WHERE tenant_id=? AND owner_user_id=?
         AND (CAST(? AS TEXT) IS NULL OR task_id=?) AND (CAST(? AS TEXT) IS NULL OR id=?)
       ORDER BY created_at DESC,id DESC LIMIT ?`,
      [actor.tenantId, actor.userId, task, task, run, run, boundedLimit(limit)]
    );
    return Promise.all(
      rows.map(async (row) => {
        const value = runOf(row);
        return { ...value, ...(await this.project?.(value)) };
      })
    );
  }

  /** Select, snapshot the occurrence, and advance the schedule in the same transaction.
   * One occurrence per selected task per pass gives other due tasks a turn during catch-up.
   */
  async materializeDue(limit = 50): Promise<number> {
    const owns = this.owns();
    return this.engine.transact(async (tx) => {
      const now = this.now();
      const nowIso = now.toISOString();
      const due = await tx.query(
        `SELECT * FROM automation_tasks WHERE ${owns.sql} AND enabled AND deleted_at IS NULL AND next_due_at <= ? ORDER BY next_due_at,id LIMIT ?`,
        [...owns.params, nowIso, boundedLimit(limit)]
      );
      let materialized = 0;
      for (const row of due.rows) {
        const task = taskOf(row);
        const scheduled = task.nextDueAt!;
        const next = nextOccurrence(task.schedule, new Date(scheduled));
        // Every writer of a task advances its version, so the version read is
        // the claim on this occurrence: a writer since the read wins, and the
        // task waits for the next pass.
        const advanced = await tx.query(
          `UPDATE automation_tasks SET next_due_at=?,last_run_at=?,enabled=?,updated_at=?,version=version+1
           WHERE id=? AND version=? AND enabled AND deleted_at IS NULL`,
          [
            next?.toISOString() ?? null,
            scheduled,
            next !== null ? 1 : 0,
            nowIso,
            task.id,
            task.version
          ]
        );
        if (advanced.changes !== 1) continue;
        const snapshot = (
          await tx.query(
            'SELECT through_at,input FROM automation_catchup_inputs WHERE task_id=? AND through_at>=? ORDER BY through_at LIMIT 1',
            [task.id, scheduled]
          )
        ).rows[0];
        await tx.query(
          `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,
             fence,attempts,available_at,created_at,execution_scope)
           VALUES(?,?,?,?,'pending',?,?,0,0,?,?,?)`,
          [
            newEntityId(),
            task.tenantId,
            task.ownerUserId,
            task.id,
            scheduled,
            snapshot ? String(snapshot['input']) : JSON.stringify(definitionOf(task)),
            nowIso,
            nowIso,
            this.engine.executionScope
          ]
        );
        if (snapshot && (!next || next.getTime() > Date.parse(String(snapshot['through_at']))))
          await tx.query('DELETE FROM automation_catchup_inputs WHERE task_id=? AND through_at=?', [
            task.id,
            snapshot['through_at'] ?? null
          ]);
        materialized++;
      }
      return materialized;
    });
  }
  async watched(limit = 200, afterId = ''): Promise<AutomationTask[]> {
    const owns = this.owns();
    const { rows } = await this.engine.query(
      `SELECT * FROM automation_tasks WHERE ${owns.sql} AND enabled AND deleted_at IS NULL AND schedule_kind='change' AND id>? ORDER BY id LIMIT ?`,
      [...owns.params, afterId, boundedLimit(limit)]
    );
    return rows.map(taskOf);
  }
  async observeChange(observed: AutomationTask, cursor: string): Promise<boolean> {
    const owns = this.owns();
    return this.engine.transact(async (tx) => {
      const held = await tx.query(
        `UPDATE automation_tasks SET version=version WHERE id=? AND tenant_id=? AND owner_user_id=? AND deleted_at IS NULL AND ${owns.sql}`,
        [observed.id, observed.tenantId, observed.ownerUserId, ...owns.params]
      );
      if (held.changes !== 1) return false;
      const task = taskOf(
        await this.readRow(
          tx,
          { tenantId: observed.tenantId, userId: observed.ownerUserId },
          observed.id
        )
      );
      if (!task.enabled || task.version !== observed.version || task.schedule.kind !== 'change')
        return false;
      const prior = (
        await tx.query(
          'SELECT definition_digest,cursor FROM automation_change_cursors WHERE task_id=?',
          [task.id]
        )
      ).rows[0];
      const sourceDigest = digest({
        source: task.schedule.source,
        resource: task.schedule.resource
      });
      const before =
        prior?.['definition_digest'] === sourceDigest
          ? String(prior['cursor'])
          : task.schedule.initialCursor;
      if (before === cursor) return false;
      const now = this.now();
      const outstanding = (
        await tx.query(
          `SELECT status,attempts,available_at,input,reason FROM automation_runs WHERE task_id=? AND ${ACTIVE} ORDER BY id LIMIT 1`,
          [task.id]
        )
      ).rows[0];
      if (outstanding) {
        const input = json<TaskDefinition>(outstanding['input']);
        if (!(
          task.schedule.coalesceMs &&
          outstanding['reason'] === 'source_changed' &&
          outstanding['status'] === 'pending' &&
          Number(outstanding['attempts']) === 0 &&
          Date.parse(String(outstanding['available_at'])) > now.getTime() &&
          input.schedule.source === task.schedule.source &&
          input.schedule.resource === task.schedule.resource
        ))
          return false;
      }
      await tx.query(
        'INSERT INTO automation_change_cursors(task_id,definition_digest,cursor) VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET definition_digest=excluded.definition_digest,cursor=excluded.cursor',
        [task.id, sourceDigest, cursor]
      );
      if (before === undefined || outstanding) return false;
      await tx.query(
        `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,input,
           fence,attempts,available_at,created_at,reason,execution_scope)
         VALUES(?,?,?,?,'pending',?,?,0,0,?,?,'source_changed',?)`,
        [
          newEntityId(),
          task.tenantId,
          task.ownerUserId,
          task.id,
          now.toISOString(),
          JSON.stringify(definitionOf(task)),
          new Date(now.getTime() + (task.schedule.coalesceMs ?? 0)).toISOString(),
          now.toISOString(),
          this.engine.executionScope
        ]
      );
      return true;
    });
  }

  /** The lease is taken only while the chosen occurrence still has the fence it was read with and no live lease. */
  async claim(leaseMs = 120_000): Promise<AutomationWork | null> {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 600_000)
      throw new Error('Invalid automation lease');
    const owns = this.owns();
    return this.engine.coordinate('automation-runs/claim', async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const claimable = `${owns.sql} AND ${ACTIVE} AND available_at<=? AND (lease_until IS NULL OR lease_until<=?)`;
      const { rows } = await this.engine.query(
        `SELECT id,fence FROM automation_runs WHERE ${claimable} ORDER BY available_at,id LIMIT ${CLAIM_CANDIDATES}`,
        [...owns.params, nowIso, nowIso]
      );
      for (const candidate of rows) {
        const claimed = (
          await this.engine.query(
            `UPDATE automation_runs SET lease_until=?,fence=fence+1,attempts=attempts+1
             WHERE id=? AND fence=? AND ${claimable} RETURNING *`,
            [
              new Date(now.getTime() + leaseMs).toISOString(),
              candidate['id'] ?? null,
              candidate['fence'] ?? null,
              ...owns.params,
              nowIso,
              nowIso
            ]
          )
        ).rows[0];
        if (claimed) return workOf(claimed);
      }
      return null;
    });
  }
  /** The lease fence every write of a claimed occurrence carries. */
  private leased(work: AutomationWork, now: string) {
    return {
      sql: 'id=? AND tenant_id=? AND owner_user_id=? AND fence=? AND lease_until>?',
      params: [work.run.id, work.run.tenantId, work.run.ownerUserId, fenceOf(work), now]
    };
  }
  async savePrepared(work: AutomationWork, prepared: Record<string, unknown>): Promise<boolean> {
    if (fenceOf(work) === null) return false;
    return this.engine.transact(async (tx) => {
      const lease = this.leased(work, this.now().toISOString());
      const held = await tx.query(
        `UPDATE automation_runs SET fence=fence WHERE ${lease.sql} AND status='pending'
           AND (reason IS NULL OR reason NOT IN ('task_paused','task_deleted'))`,
        lease.params
      );
      if (held.changes !== 1) return false;
      const current = (
        await tx.query('SELECT prepared FROM automation_runs WHERE id=?', [work.run.id])
      ).rows[0]?.['prepared'];
      if (current != null && digest(json(current)) !== digest(prepared)) return false;
      await tx.query('UPDATE automation_runs SET prepared=? WHERE id=?', [
        JSON.stringify(prepared),
        work.run.id
      ]);
      return true;
    });
  }
  async started(work: AutomationWork, executionId: string): Promise<boolean> {
    if (!executionId.trim()) throw new Error('Execution authority must return a real ID');
    if (fenceOf(work) === null) return false;
    const now = this.now().toISOString();
    const lease = this.leased(work, now);
    const { changes } = await this.engine.query(
      `UPDATE automation_runs SET status='running',agent_execution_id=?,started_at=COALESCE(started_at,?),lease_until=NULL,available_at=?
       WHERE ${lease.sql} AND status='pending' AND prepared IS NOT NULL`,
      [executionId, now, now, ...lease.params]
    );
    return changes === 1;
  }
  async finish(
    work: AutomationWork,
    status: 'succeeded' | 'failed' | 'skipped',
    reason: string | null = null
  ): Promise<boolean> {
    if (reason && reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    if (fenceOf(work) === null) return false;
    const now = this.now().toISOString();
    const lease = this.leased(work, now);
    const { changes } = await this.engine.query(
      `UPDATE automation_runs SET status=?,reason=?,finished_at=?,lease_until=NULL
       WHERE ${lease.sql} AND ${
         status === 'succeeded' ? "status='running' AND agent_execution_id IS NOT NULL" : ACTIVE
       }`,
      [status, reason, now, ...lease.params]
    );
    return changes === 1;
  }
  async release(work: AutomationWork, delayMs: number): Promise<boolean> {
    if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 86_400_000)
      throw new Error('Invalid automation retry delay');
    if (fenceOf(work) === null) return false;
    const now = this.now();
    const lease = this.leased(work, now.toISOString());
    const { changes } = await this.engine.query(
      `UPDATE automation_runs SET lease_until=NULL,available_at=? WHERE ${lease.sql} AND ${ACTIVE}`,
      [new Date(now.getTime() + delayMs).toISOString(), ...lease.params]
    );
    return changes === 1;
  }
  async nextWorkAt(after?: number): Promise<number | null> {
    const owns = this.owns();
    const afterIso = after === undefined ? null : new Date(after).toISOString();
    const runAt =
      'CASE WHEN lease_until IS NOT NULL AND lease_until>available_at THEN lease_until ELSE available_at END';
    const [tasks, runs] = await Promise.all([
      this.engine.query(
        `SELECT MIN(next_due_at) AS at FROM automation_tasks
          WHERE ${owns.sql} AND enabled AND deleted_at IS NULL
            AND (CAST(? AS TEXT) IS NULL OR next_due_at>?)`,
        [...owns.params, afterIso, afterIso]
      ),
      this.engine.query(
        `SELECT MIN(${runAt}) AS at FROM automation_runs
          WHERE ${owns.sql} AND ${ACTIVE} AND (CAST(? AS TEXT) IS NULL OR ${runAt}>?)`,
        [...owns.params, afterIso, afterIso]
      )
    ]);
    let earliest: number | null = null;
    for (const raw of [tasks.rows[0]?.['at'], runs.rows[0]?.['at']]) {
      if (raw == null) continue;
      const ms = Date.parse(String(raw));
      if (Number.isFinite(ms)) earliest = earliest === null ? ms : Math.min(earliest, ms);
    }
    return earliest;
  }
}
