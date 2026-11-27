import { planScheduleEdit, shouldStopRuns } from './schedule-edit.js';
import { createHash } from 'node:crypto';
import {
  SqliteOwnerError,
  type SqliteDatabase,
  type SqliteStatement,
  type SqliteValue
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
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
import type { AutomationStore } from './store-port.js';

type StoredTask = AutomationTask & { deleted: boolean };
type StoredRun = {
  run: AutomationRun;
  input: TaskDefinition;
  prepared: Record<string, unknown> | null;
  fence: number;
  attempts: number;
  leaseUntil: number | null;
  availableAt?: number | null;
};
const bound = (n: number) => (Number.isFinite(n) ? Math.min(200, Math.max(1, Math.floor(n))) : 50);
const missing = () =>
  new AutomationError('automation_task_not_found', 404, 'Automation task not found.');
const conflict = () =>
  new AutomationError(
    'automation_idempotency_conflict',
    409,
    'Write key already used for a different request.'
  );
const jsonFieldExpr = (column: string, path: string) =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
const jsonType = (path: string) =>
  `CASE WHEN json_valid(facts) THEN json_type(facts, '${path}') END`;
const nextDueAtField = "json_extract(facts, '$.nextDueAt')";
const dueYear = `substr(${nextDueAtField}, 1, 4)`;
const dueMonth = `substr(${nextDueAtField}, 6, 2)`;
// Only fixed-width, normalized UTC strings have the same date and sort order in SQL and JS.
const nextDueAtUtcExpr = `CASE WHEN json_valid(facts) THEN
  CASE WHEN typeof(${nextDueAtField}) = 'text'
    AND length(CAST(${nextDueAtField} AS BLOB)) = 24
    AND ${nextDueAtField} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'
    AND ${dueMonth} BETWEEN '01' AND '12'
    AND substr(${nextDueAtField}, 9, 2) BETWEEN '01' AND CASE
      WHEN ${dueMonth} = '02' THEN CASE
        WHEN ${dueYear} % 4 = 0 AND (${dueYear} % 100 <> 0 OR ${dueYear} % 400 = 0) THEN '29'
        ELSE '28' END
      WHEN ${dueMonth} IN ('04', '06', '09', '11') THEN '30'
      ELSE '31' END
    AND substr(${nextDueAtField}, 12, 2) <= '23'
  THEN ${nextDueAtField} END
END`;
const activeTaskWhere = `${jsonFieldExpr('facts', '$.enabled')} = 1 AND coalesce(${jsonFieldExpr('facts', '$.deleted')}, 0) = 0`;
const legacyDueWhere = `${activeTaskWhere}
  AND ${jsonType('$.nextDueAt')} = 'text'
  AND ${nextDueAtUtcExpr} IS NULL`;
const availableAtExpr =
  "CASE WHEN json_valid(facts) THEN CASE WHEN json_type(facts, '$.availableAt') = 'null' THEN 0 ELSE json_extract(facts, '$.availableAt') END END";
// Only fixed-width UTC ISO strings from Date.prototype.toISOString() match BINARY and localeCompare order.
const runCreatedAtExpr = jsonFieldExpr('facts', '$.run.createdAt');
const normalizeAvailableAt = (value: number | null | undefined): number | null =>
  value === null ? 0 : typeof value === 'number' ? value : null;
const isActiveRun = ({ run }: StoredRun) => run.status === 'pending' || run.status === 'running';

function parseNonSqlJson<T>(facts: unknown): T | undefined {
  if (typeof facts !== 'string') return undefined;
  try {
    return JSON.parse(facts) as T;
  } catch {
    return undefined;
  }
}

/** Durable occurrence authority. Timers only wake the shared dispatcher; persisted cursors own catch-up. */
export class SqliteAutomationStore implements AutomationStore {
  private constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => Date,
    private readonly project?: (
      run: AutomationRun
    ) => Promise<Pick<AutomationRun, 'sessionId' | 'pendingInteraction'>>
  ) {}
  async sessionMetadata(actor: AutomationActor, sessionIds: readonly string[]) {
    if (!sessionIds.length) return {};
    const { rows } = await this.db.query(
      `SELECT s.id,s.title,s.title_source,r.scheduled_at,${jsonFieldExpr('r.facts', '$.input.name')} AS task_name,
              ${jsonFieldExpr('r.facts', '$.prepared.submission.prompt')} AS entry_prompt,
              CASE WHEN NOT json_valid(r.facts) THEN r.facts END AS non_sql_facts
         FROM sessions s JOIN session_aliases a ON a.session_id=s.id AND a.tenant_id=s.tenant_id
         JOIN automation_runs r ON r.tenant_id=a.tenant_id AND r.id=a.source_id
         WHERE a.source_kind='agent-execution' AND r.tenant_id=? AND r.owner_user_id=?
           AND s.id IN (SELECT value FROM json_each(?))`,
      [actor.tenantId, actor.userId, JSON.stringify(sessionIds)]
    );
    return Object.fromEntries(
      rows.map((row) => {
        const facts = parseNonSqlJson<{
          input?: { name?: string };
          prepared?: { submission?: { prompt?: string } };
        }>(row.non_sql_facts);
        const taskName = row.task_name ?? facts?.input?.name;
        const entryPrompt = row.entry_prompt ?? facts?.prepared?.submission?.prompt;
        const scheduledAt = String(row.scheduled_at);
        return [
          String(row.id),
          taskName == null
            ? { scheduledTask: true as const, scheduledAt }
            : automationSessionProjection({
                title: String(row.title),
                title_source: row.title_source == null ? null : String(row.title_source),
                task_name: String(taskName),
                scheduled_at: scheduledAt,
                entry_prompt: entryPrompt == null ? null : String(entryPrompt)
              })
        ];
      })
    );
  }
  static async open(
    db: SqliteDatabase,
    options: {
      now?: () => Date;
      project?: (
        run: AutomationRun
      ) => Promise<Pick<AutomationRun, 'sessionId' | 'pendingInteraction'>>;
    } = {}
  ) {
    await db.coordinate('automation:initialize', async () => {
      await applyDomainMigrations(db, 'automation', [
        {
          version: 1,
          statements: [
            {
              sql: `CREATE TABLE automation_tasks(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, facts TEXT NOT NULL);
      CREATE TABLE automation_runs(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES automation_tasks(id), tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, scheduled_at TEXT NOT NULL, facts TEXT NOT NULL, UNIQUE(task_id,scheduled_at));
      CREATE INDEX automation_runs_owner ON automation_runs(tenant_id,owner_user_id);
      CREATE TABLE automation_write_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,request_digest TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES automation_tasks(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));`,
              script: true
            }
          ]
        },
        {
          version: 2,
          statements: [
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_tasks_due_idx ON automation_tasks(${nextDueAtUtcExpr}, id) WHERE ${activeTaskWhere} AND ${nextDueAtUtcExpr} IS NOT NULL`
            },
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_tasks_legacy_due_idx ON automation_tasks(id) WHERE ${legacyDueWhere}`
            },
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_tasks_change_idx ON automation_tasks(id) WHERE ${activeTaskWhere} AND ${jsonFieldExpr('facts', '$.schedule.kind')} = 'change'`
            },
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_runs_active_idx ON automation_runs(${availableAtExpr}, id) WHERE ${jsonFieldExpr('facts', '$.run.status')} IN ('pending', 'running')`
            },
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_runs_task_active_idx ON automation_runs(task_id, ${jsonFieldExpr('facts', '$.run.status')})`
            },
            {
              sql: 'CREATE INDEX IF NOT EXISTS automation_runs_non_sql_json_idx ON automation_runs(id) WHERE NOT json_valid(facts)'
            },
            {
              sql: 'CREATE INDEX IF NOT EXISTS automation_tasks_non_sql_json_idx ON automation_tasks(id) WHERE NOT json_valid(facts)'
            }
          ]
        },
        {
          version: 3,
          statements: [
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_runs_owner_created_idx ON automation_runs(tenant_id, owner_user_id, ${runCreatedAtExpr} DESC, id DESC) WHERE json_valid(facts)`
            },
            {
              sql: `CREATE INDEX IF NOT EXISTS automation_runs_task_created_idx ON automation_runs(tenant_id, owner_user_id, task_id, ${runCreatedAtExpr} DESC, id DESC) WHERE json_valid(facts)`
            }
          ]
        }
      ]);
      const changeSql =
        'CREATE TABLE automation_change_cursors(task_id TEXT PRIMARY KEY REFERENCES automation_tasks(id) ON DELETE CASCADE,definition_digest TEXT NOT NULL,cursor TEXT NOT NULL)';
      const originalChangeSql = changeSql.replace(' ON DELETE CASCADE', '');
      // Two v1 statements reached local development hosts. Verify the exact known
      // history before upgrading; never rewrite a stored checksum or accept unknown SQL.
      const recorded = (
        await db.query(
          "SELECT checksum FROM keeco_domain_migrations WHERE domain='automation-changes' AND version=1"
        )
      ).rows[0]?.checksum;
      const expandedChecksum = createHash('sha256')
        .update(JSON.stringify([{ sql: changeSql }]))
        .digest('hex');
      await applyDomainMigrations(db, 'automation-changes', [
        {
          version: 1,
          statements: [{ sql: recorded === expandedChecksum ? changeSql : originalChangeSql }]
        },
        {
          version: 2,
          statements: [
            {
              script: true,
              sql: `
      ALTER TABLE automation_change_cursors RENAME TO automation_change_cursors_v1;
      ${changeSql};
      INSERT INTO automation_change_cursors(task_id,definition_digest,cursor)
        SELECT task_id,definition_digest,cursor FROM automation_change_cursors_v1;
      DROP TABLE automation_change_cursors_v1;
    `
            }
          ]
        }
      ]);
      await applyDomainMigrations(db, 'automation-catchup-inputs', [
        {
          version: 1,
          statements: [
            {
              sql: 'CREATE TABLE automation_catchup_inputs(task_id TEXT NOT NULL REFERENCES automation_tasks(id) ON DELETE CASCADE, through_at TEXT NOT NULL, input TEXT NOT NULL, PRIMARY KEY(task_id,through_at))'
            }
          ]
        }
      ]);
    });
    return new SqliteAutomationStore(db, options.now ?? (() => new Date()), options.project);
  }
  private async nonSqlTasks(): Promise<StoredTask[]> {
    const { rows } = await this.db.query(
      `SELECT facts FROM automation_tasks INDEXED BY automation_tasks_non_sql_json_idx
       WHERE NOT json_valid(facts)`
    );
    return rows.flatMap(({ facts }) => {
      const task = parseNonSqlJson<StoredTask>(facts);
      return task ? [task] : [];
    });
  }
  private async nonSqlRuns(
    taskId?: string,
    onlyActive = false,
    actor?: AutomationActor
  ): Promise<StoredRun[]> {
    // Keyset-paginate the small partial index and split pages on worker byte limits.
    const runs: StoredRun[] = [];
    let afterId = '';
    let pageLimit = 64;
    const scopeSql =
      (actor ? ' AND tenant_id=? AND owner_user_id=?' : '') +
      (taskId === undefined ? '' : ' AND task_id=?');
    for (;;) {
      let rows: Record<string, unknown>[];
      try {
        const params: SqliteValue[] = [
          ...(actor ? [actor.tenantId, actor.userId] : []),
          ...(taskId === undefined ? [] : [taskId]),
          afterId,
          pageLimit
        ];
        ({ rows } = await this.db.query(
          `SELECT id, facts FROM automation_runs INDEXED BY automation_runs_non_sql_json_idx
           WHERE NOT json_valid(facts)${scopeSql} AND id > ?
           ORDER BY id LIMIT ?`,
          params
        ));
      } catch (error) {
        if (
          error instanceof SqliteOwnerError &&
          error.code === 'sqlite_result_limit' &&
          pageLimit > 1
        ) {
          pageLimit = Math.max(1, Math.floor(pageLimit / 2));
          continue;
        }
        throw error;
      }
      if (!rows.length) break;
      for (const { id, facts } of rows) {
        afterId = String(id);
        const row = parseNonSqlJson<StoredRun>(facts);
        if (row?.run && (!onlyActive || isActiveRun(row))) runs.push(row);
      }
      if (rows.length < pageLimit) break;
    }
    return runs;
  }
  private async pendingUnstartedRunsForTask(taskId: string): Promise<StoredRun[]> {
    const { rows } = await this.db.query(
      `SELECT facts FROM automation_runs
       WHERE task_id=?
         AND ${jsonFieldExpr('facts', '$.run.status')} = 'pending'
         AND ${jsonFieldExpr('facts', '$.attempts')} = 0`,
      [taskId]
    );
    const pending = new Map<string, StoredRun>();
    for (const { facts } of rows) {
      const row = JSON.parse(String(facts)) as StoredRun;
      pending.set(row.run.id, row);
    }
    for (const row of await this.nonSqlRuns(taskId)) {
      const { id, status } = row.run;
      if (
        row.run.taskId === taskId &&
        status === 'pending' &&
        row.attempts === 0 &&
        !pending.has(id)
      )
        pending.set(id, row);
    }
    return [...pending.values()];
  }
  private async read(actor: AutomationActor, id: string, includeDeleted = false) {
    const row = (
      await this.db.query(
        'SELECT facts FROM automation_tasks WHERE id=? AND tenant_id=? AND owner_user_id=?',
        [id, actor.tenantId, actor.userId]
      )
    ).rows[0];
    const task = row ? (JSON.parse(String(row.facts)) as StoredTask) : null;
    if (!task || (task.deleted && !includeDeleted)) throw missing();
    return task;
  }
  private task(task: StoredTask): AutomationTask {
    const { deleted: _deleted, ...value } = task;
    return value;
  }
  private updateRun(value: StoredRun, before: StoredRun): SqliteStatement {
    return {
      sql: 'UPDATE automation_runs SET facts=? WHERE id=? AND facts=? RETURNING id',
      params: [JSON.stringify(value), value.run.id, JSON.stringify(before)],
      expectRows: 1
    };
  }
  private skip(rows: StoredRun[], taskId: string, reason: string): SqliteStatement[] {
    return rows
      .filter(
        (row) => row.run.taskId === taskId && row.run.status === 'pending' && row.attempts === 0
      )
      .map((row) =>
        this.updateRun(
          {
            ...row,
            run: { ...row.run, status: 'skipped', reason, finishedAt: this.now().toISOString() }
          },
          row
        )
      );
  }
  async get(actor: AutomationActor, id: string) {
    return this.task(await this.read(actorSchema.parse(actor), id));
  }
  async list(actor: AutomationActor, limit = 50, includePaused = true) {
    actor = actorSchema.parse(actor);
    const { rows } = includePaused
      ? await this.db.query(
          `SELECT 0 AS non_sql, facts FROM automation_tasks
           WHERE tenant_id=?
             AND owner_user_id=?
             AND coalesce(${jsonFieldExpr('facts', '$.deleted')}, 0) = 0`,
          [actor.tenantId, actor.userId]
        )
      : await this.db.query(
          `SELECT 0 AS non_sql, facts FROM automation_tasks
           WHERE tenant_id=?
             AND owner_user_id=?
             AND coalesce(${jsonFieldExpr('facts', '$.deleted')}, 0) = 0
             AND ${jsonFieldExpr('facts', '$.enabled')} = 1
           UNION ALL
           SELECT 1 AS non_sql, facts FROM automation_tasks INDEXED BY automation_tasks_non_sql_json_idx
           WHERE NOT json_valid(facts)
             AND tenant_id=?
             AND owner_user_id=?`,
          [actor.tenantId, actor.userId, actor.tenantId, actor.userId]
        );
    return rows
      .map((row) => JSON.parse(String(row.facts)) as StoredTask)
      .filter(
        (t) =>
          t.tenantId === actor.tenantId &&
          t.ownerUserId === actor.userId &&
          !t.deleted &&
          (includePaused || t.enabled)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, bound(limit))
      .map((t) => this.task(t));
  }
  async findWrite(actor: AutomationActor, key: string) {
    actor = actorSchema.parse(actor);
    if (!key.trim())
      throw new AutomationError('automation_write_key_required', 400, 'A write key is required.');
    const row = (
      await this.db.query(
        'SELECT task_id FROM automation_write_receipts WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
        [actor.tenantId, actor.userId, key.trim()]
      )
    ).rows[0];
    return row ? this.get(actor, String(row.task_id)) : null;
  }
  async write(
    actor: AutomationActor,
    input: TaskCommand,
    taskId?: string,
    guard?: AutomationWriteGuard
  ) {
    actor = actorSchema.parse(actor);
    const command = commandSchema.parse(input);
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
    const requestDigest = digest({
      actor,
      operation: taskId ? 'update' : 'create',
      taskId,
      request,
      expectedDefinitionDigest: command.expectedDefinitionDigest
    });
    return this.db.coordinate('automation', async () => {
      if (command.idempotencyKey) {
        const receipt = (
          await this.db.query(
            'SELECT request_digest,task_id FROM automation_write_receipts WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
            [actor.tenantId, actor.userId, command.idempotencyKey]
          )
        ).rows[0];
        if (receipt) {
          if (receipt.request_digest !== requestDigest) throw conflict();
          return this.get(actor, String(receipt.task_id));
        }
      }
      const current = taskId ? await this.read(actor, taskId) : undefined;
      if (current) assertAutomationDefinition(current, command.expectedDefinitionDigest);
      const definition = applyCommand(command, current);
      const now = this.now();
      const { next, reset, snapshot } = planScheduleEdit(current, definition, now);
      definition.enabled =
        definition.enabled && (next !== null || definition.schedule.kind === 'change');
      const task: StoredTask = {
        ...definition,
        id: taskId ?? newEntityId(),
        tenantId: actor.tenantId,
        ownerUserId: actor.userId,
        version: (current?.version ?? 0) + 1,
        definitionDigest: definitionDigest(actor, definition),
        nextDueAt: next?.toISOString() ?? null,
        lastRunAt: current?.lastRunAt ?? null,
        createdAt: current?.createdAt ?? now.toISOString(),
        updatedAt: now.toISOString(),
        deleted: false
      };
      const statements: SqliteStatement[] = [
        current
          ? {
              sql: 'UPDATE automation_tasks SET facts=? WHERE id=? AND facts=? RETURNING id',
              params: [JSON.stringify(task), task.id, JSON.stringify(current)],
              expectRows: 1
            }
          : {
              sql: 'INSERT INTO automation_tasks VALUES(?,?,?,?)',
              params: [task.id, task.tenantId, task.ownerUserId, JSON.stringify(task)]
            }
      ];
      if (current && reset)
        statements.push({
          sql: 'DELETE FROM automation_catchup_inputs WHERE task_id=?',
          params: [task.id]
        });
      if (snapshot)
        statements.push({
          sql: 'INSERT INTO automation_catchup_inputs(task_id,through_at,input) VALUES(?,?,?) ON CONFLICT(task_id,through_at) DO NOTHING',
          params: [task.id, snapshot.through.toISOString(), JSON.stringify(snapshot.input)]
        });
      if (shouldStopRuns(task, command))
        statements.push(
          ...this.skip(await this.pendingUnstartedRunsForTask(task.id), task.id, 'task_paused')
        );
      if (command.idempotencyKey)
        statements.push({
          sql: 'INSERT INTO automation_write_receipts VALUES(?,?,?,?,?)',
          params: [actor.tenantId, actor.userId, command.idempotencyKey, requestDigest, task.id]
        });
      const commit = async () => {
        await this.db.transaction(statements);
        return this.get(actor, task.id);
      };
      return guard ? guard(commit) : commit();
    });
  }
  setEnabled(actor: AutomationActor, id: string, enabled: boolean) {
    return this.write(actor, { enabled, patchFields: ['enabled'] }, id);
  }
  async delete(actor: AutomationActor, id: string, expectedDefinitionDigest?: string) {
    actor = actorSchema.parse(actor);
    await this.db.coordinate('automation', async () => {
      const current = await this.read(actor, id, true);
      assertAutomationDefinition(current, expectedDefinitionDigest);
      if (current.deleted) return;
      const task = {
        ...current,
        deleted: true,
        enabled: false,
        nextDueAt: null,
        updatedAt: this.now().toISOString(),
        version: current.version + 1
      };
      await this.db.transaction([
        {
          sql: 'UPDATE automation_tasks SET facts=? WHERE id=? AND facts=? RETURNING id',
          params: [JSON.stringify(task), id, JSON.stringify(current)],
          expectRows: 1
        },
        { sql: 'DELETE FROM automation_catchup_inputs WHERE task_id=?', params: [id] },
        ...this.skip(await this.pendingUnstartedRunsForTask(id), id, 'task_deleted')
      ]);
    });
  }
  async listRuns(actor: AutomationActor, taskId?: string, limit = 50, runId?: string) {
    actor = actorSchema.parse(actor);
    const taskFilter = taskId || undefined;
    const pageSize = bound(limit);
    // Hold the store coordination lock across SQL + deep-JSON reads so mutations cannot interleave,
    // and release it before async session projection. Corrupt facts rows are omitted so one bad
    // record cannot break the owner's run list.
    const rows = await this.db.coordinate('automation', async () => {
      if (runId !== undefined) {
        const sql = `SELECT facts FROM automation_runs
          WHERE id=? AND tenant_id=? AND owner_user_id=?${taskFilter ? ' AND task_id=?' : ''}
          LIMIT 1`;
        const params = taskFilter
          ? [runId, actor.tenantId, actor.userId, taskFilter]
          : [runId, actor.tenantId, actor.userId];
        return (await this.db.query(sql, params)).rows
          .flatMap((row) => {
            const parsed = parseNonSqlJson<StoredRun>(row.facts);
            return parsed?.run ? [parsed] : [];
          })
          .filter((r) => !taskFilter || r.run.taskId === taskFilter)
          .slice(0, pageSize);
      }
      const baseSql = taskFilter
        ? `SELECT facts FROM automation_runs
           WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND json_valid(facts)
           ORDER BY ${runCreatedAtExpr} DESC, id DESC`
        : `SELECT facts FROM automation_runs
           WHERE tenant_id=? AND owner_user_id=? AND json_valid(facts)
           ORDER BY ${runCreatedAtExpr} DESC, id DESC`;
      const baseParams: SqliteValue[] = taskFilter
        ? [actor.tenantId, actor.userId, taskFilter]
        : [actor.tenantId, actor.userId];
      const sqlRows: StoredRun[] = [];
      let offset = 0;
      for (;;) {
        const sql =
          offset === 0
            ? `${baseSql}\n           LIMIT ?`
            : `${baseSql}\n           LIMIT ? OFFSET ?`;
        const params: SqliteValue[] =
          offset === 0 ? [...baseParams, pageSize] : [...baseParams, pageSize, offset];
        const rawRows = (await this.db.query(sql, params)).rows;
        for (const row of rawRows) {
          const parsed = parseNonSqlJson<StoredRun>(row.facts);
          if (parsed?.run && parsed?.input && (!taskFilter || parsed.run.taskId === taskFilter)) {
            sqlRows.push(parsed);
            if (sqlRows.length >= pageSize) break;
          }
        }
        if (sqlRows.length >= pageSize || rawRows.length < pageSize) break;
        offset += rawRows.length;
      }
      const nonSql = (await this.nonSqlRuns(taskFilter, false, actor)).filter(
        (r) =>
          r.run.tenantId === actor.tenantId &&
          r.run.ownerUserId === actor.userId &&
          (!taskFilter || r.run.taskId === taskFilter)
      );
      if (!nonSql.length) return sqlRows;
      const merged = new Map<string, StoredRun>();
      for (const r of sqlRows) merged.set(r.run.id, r);
      for (const r of nonSql) if (!merged.has(r.run.id)) merged.set(r.run.id, r);
      return [...merged.values()]
        .sort(
          (a, b) =>
            b.run.createdAt.localeCompare(a.run.createdAt) || b.run.id.localeCompare(a.run.id)
        )
        .slice(0, pageSize);
    });
    return Promise.all(
      rows.map(async (row) => ({
        ...row.run,
        taskName: row.input.name,
        agentId: row.input.agentId,
        schedule: row.input.schedule,
        ...(await this.project?.(row.run))
      }))
    );
  }
  async inFlight(actor: AutomationActor, id: string) {
    actor = actorSchema.parse(actor);
    const { rows } = await this.db.query(
      `SELECT facts FROM automation_runs
       WHERE task_id=?
         AND tenant_id=?
         AND owner_user_id=?
         AND ${jsonFieldExpr('facts', '$.run.status')} = 'running'
         AND ${jsonType('$.run.agentExecutionId')} IS NOT 'null'`,
      [id, actor.tenantId, actor.userId]
    );
    const seen = new Set<string>();
    const runs: AutomationRun[] = [];
    for (const row of rows) {
      const parsed = JSON.parse(String(row.facts)) as StoredRun;
      if (parsed?.run && !seen.has(parsed.run.id)) {
        seen.add(parsed.run.id);
        runs.push(parsed.run);
      }
    }
    for (const row of await this.nonSqlRuns(id, true)) {
      if (!seen.has(row.run.id)) {
        seen.add(row.run.id);
        runs.push(row.run);
      }
    }
    return runs.filter(
      (r) =>
        r.tenantId === actor.tenantId &&
        r.ownerUserId === actor.userId &&
        r.taskId === id &&
        r.status === 'running' &&
        r.agentExecutionId !== null
    );
  }
  async materializeDue(limit = 50) {
    return this.db.coordinate('automation', async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const batchSize = bound(limit);
      // A positive extended year sorts before four-digit years, but is later than all of them.
      const utcUpperBound = nowIso.startsWith('+') ? ':' : nowIso;
      const { rows: canonical } = await this.db.query(
        `SELECT facts FROM automation_tasks
         WHERE ${activeTaskWhere}
           AND ${nextDueAtUtcExpr} IS NOT NULL
           AND ${nextDueAtUtcExpr} <= ?
         ORDER BY ${nextDueAtUtcExpr}, id
         LIMIT ?`,
        [utcUpperBound, batchSize]
      );
      // Old cursors may use offsets or omit milliseconds. Compare their instants for
      // eligibility, then order the combined batch by the original cursor strings.
      const { rows: legacy } = await this.db.query(
        `SELECT facts FROM automation_tasks WHERE ${legacyDueWhere}`
      );
      const nonSql = await this.nonSqlTasks();
      const due = canonical.map((row) => JSON.parse(String(row.facts)) as StoredTask);
      if (legacy.length || nonSql.length) {
        const fallbackTasks = legacy.map(({ facts }) => parseNonSqlJson<StoredTask>(facts));
        for (const task of fallbackTasks.concat(nonSql)) {
          if (
            task?.enabled &&
            !task.deleted &&
            typeof task.nextDueAt === 'string' &&
            Date.parse(task.nextDueAt) <= now.getTime()
          )
            due.push(task);
        }
        due.sort((a, b) => a.nextDueAt!.localeCompare(b.nextDueAt!) || a.id.localeCompare(b.id));
        due.splice(batchSize);
      }
      const statements: SqliteStatement[] = [];
      for (const task of due) {
        const scheduled = new Date(task.nextDueAt!);
        const next = nextOccurrence(task.schedule, scheduled);
        const snapshot = (
          await this.db.query(
            'SELECT through_at,input FROM automation_catchup_inputs WHERE task_id=? AND through_at>=? ORDER BY through_at LIMIT 1',
            [task.id, scheduled.toISOString()]
          )
        ).rows[0];
        const run: StoredRun = {
          run: {
            id: newEntityId(),
            tenantId: task.tenantId,
            ownerUserId: task.ownerUserId,
            taskId: task.id,
            status: 'pending',
            scheduledAt: task.nextDueAt!,
            startedAt: null,
            finishedAt: null,
            agentExecutionId: null,
            reason: null,
            createdAt: nowIso
          },
          input: snapshot
            ? (JSON.parse(String(snapshot.input)) as TaskDefinition)
            : definitionOf(task),
          prepared: null,
          fence: 0,
          attempts: 0,
          leaseUntil: null,
          availableAt: now.getTime()
        };
        statements.push(
          {
            sql: 'INSERT INTO automation_runs VALUES(?,?,?,?,?,?)',
            params: [
              run.run.id,
              task.id,
              task.tenantId,
              task.ownerUserId,
              run.run.scheduledAt,
              JSON.stringify(run)
            ]
          },
          {
            sql: 'UPDATE automation_tasks SET facts=? WHERE id=? AND facts=? RETURNING id',
            params: [
              JSON.stringify({
                ...task,
                nextDueAt: next?.toISOString() ?? null,
                lastRunAt: task.nextDueAt,
                enabled: next !== null,
                updatedAt: nowIso,
                version: task.version + 1
              }),
              task.id,
              JSON.stringify(task)
            ],
            expectRows: 1
          }
        );
        if (snapshot && (!next || next.toISOString() > String(snapshot.through_at)))
          statements.push({
            sql: 'DELETE FROM automation_catchup_inputs WHERE task_id=? AND through_at=?',
            params: [task.id, String(snapshot.through_at)]
          });
      }
      if (statements.length) await this.db.transaction(statements);
      return due.length;
    });
  }
  async watched(limit = 200, afterId = '') {
    const pageSize = bound(limit);
    const { rows } = await this.db.query(
      `SELECT 0 AS non_sql, facts FROM (
         SELECT facts FROM automation_tasks
         WHERE ${activeTaskWhere}
           AND ${jsonFieldExpr('facts', '$.schedule.kind')} = 'change'
           AND id > ?
         ORDER BY id
         LIMIT ?
       )
       UNION ALL
       SELECT 1 AS non_sql, facts FROM automation_tasks INDEXED BY automation_tasks_non_sql_json_idx
       WHERE NOT json_valid(facts)
         AND id > ?`,
      [afterId, pageSize, afterId]
    );
    const watched = new Map<string, StoredTask>();
    for (const row of rows) {
      const task =
        Number(row.non_sql) === 1
          ? parseNonSqlJson<StoredTask>(row.facts)
          : (JSON.parse(String(row.facts)) as StoredTask);
      if (
        task?.enabled &&
        !task.deleted &&
        task.schedule?.kind === 'change' &&
        task.id > afterId &&
        !watched.has(task.id)
      )
        watched.set(task.id, task);
    }
    return [...watched.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, pageSize);
  }
  async observeChange(observed: AutomationTask, cursor: string) {
    return this.db.coordinate('automation', async () => {
      const task = await this.read(
        { tenantId: observed.tenantId, userId: observed.ownerUserId },
        observed.id
      );
      if (!task.enabled || task.version !== observed.version || task.schedule.kind !== 'change')
        return false;
      const prior = (
        await this.db.query('SELECT * FROM automation_change_cursors WHERE task_id=?', [task.id])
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
          await this.db.query(
            `SELECT 1 FROM automation_runs
             WHERE task_id=? AND ${jsonFieldExpr('facts', '$.run.status')} IN ('pending', 'running')
             LIMIT 1`,
            [task.id]
          )
        ).rows[0] ||
        (await this.nonSqlRuns(task.id, true)).length > 0
      )
        return false;
      const now = this.now();
      // Snapshot observations coalesce while busy; do not claim an event-complete stream.
      const statements: SqliteStatement[] = [
        {
          sql: 'INSERT INTO automation_change_cursors VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET definition_digest=excluded.definition_digest,cursor=excluded.cursor',
          params: [task.id, sourceDigest, cursor]
        }
      ];
      if (before !== undefined) {
        const run: StoredRun = {
          run: {
            id: newEntityId(),
            tenantId: task.tenantId,
            ownerUserId: task.ownerUserId,
            taskId: task.id,
            status: 'pending',
            scheduledAt: now.toISOString(),
            startedAt: null,
            finishedAt: null,
            agentExecutionId: null,
            reason: 'source_changed',
            createdAt: now.toISOString()
          },
          input: definitionOf(task),
          prepared: null,
          fence: 0,
          attempts: 0,
          leaseUntil: null,
          availableAt: now.getTime()
        };
        statements.push({
          sql: 'INSERT INTO automation_runs VALUES(?,?,?,?,?,?)',
          params: [
            run.run.id,
            task.id,
            task.tenantId,
            task.ownerUserId,
            run.run.scheduledAt,
            JSON.stringify(run)
          ]
        });
      }
      await this.db.transaction(statements);
      return before !== undefined;
    });
  }
  async claim(leaseMs = 120_000): Promise<AutomationWork | null> {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 600_000)
      throw new Error('Invalid automation lease');
    return this.db.coordinate('automation', async () => {
      const now = this.now().getTime();
      const sqlCandidate = (
        await this.db.query(
          `SELECT facts FROM automation_runs
           WHERE ${jsonFieldExpr('facts', '$.run.status')} IN ('pending', 'running')
             AND ${availableAtExpr} <= ?
             AND (
               ${jsonType('$.leaseUntil')} = 'null'
               OR ${jsonFieldExpr('facts', '$.leaseUntil')} <= ?
             )
           ORDER BY ${availableAtExpr}, id
           LIMIT 1`,
          [now, now]
        )
      ).rows[0];
      let row = sqlCandidate ? (JSON.parse(String(sqlCandidate.facts)) as StoredRun) : undefined;
      let rowAvailableAt = normalizeAvailableAt(row?.availableAt);
      // SQLite rejects deeply nested JSON that JavaScript can still read.
      for (const fallback of await this.nonSqlRuns(undefined, true)) {
        const availableAt = normalizeAvailableAt(fallback.availableAt);
        const claimable =
          isActiveRun(fallback) &&
          availableAt !== null &&
          availableAt <= now &&
          (fallback.leaseUntil === null || fallback.leaseUntil <= now);
        if (!claimable) continue;
        if (
          !row ||
          rowAvailableAt === null ||
          availableAt < rowAvailableAt ||
          (availableAt === rowAvailableAt && fallback.run.id < row.run.id)
        ) {
          row = fallback;
          rowAvailableAt = availableAt;
        }
      }
      if (!row) return null;
      const next = {
        ...row,
        fence: row.fence + 1,
        attempts: row.attempts + 1,
        leaseUntil: now + leaseMs
      };
      await this.db.transaction([this.updateRun(next, row)]);
      return {
        run: next.run,
        input: next.input,
        prepared: next.prepared,
        fence: String(next.fence),
        attempts: next.attempts
      };
    });
  }
  private async mutate(work: AutomationWork, change: (row: StoredRun) => StoredRun | null) {
    return this.db.coordinate('automation', async () => {
      const found = (
        await this.db.query(
          'SELECT facts FROM automation_runs WHERE id=? AND tenant_id=? AND owner_user_id=?',
          [work.run.id, work.run.tenantId, work.run.ownerUserId]
        )
      ).rows[0];
      const row = found ? (JSON.parse(String(found.facts)) as StoredRun) : undefined;
      if (
        !row ||
        row.run.id !== work.run.id ||
        row.run.tenantId !== work.run.tenantId ||
        row.run.ownerUserId !== work.run.ownerUserId ||
        String(row.fence) !== work.fence ||
        !row.leaseUntil ||
        row.leaseUntil <= this.now().getTime()
      )
        return false;
      const next = change(row);
      if (!next) return false;
      await this.db.transaction([this.updateRun(next, row)]);
      return true;
    });
  }
  savePrepared(work: AutomationWork, prepared: Record<string, unknown>) {
    return this.mutate(work, (row) =>
      row.run.status === 'pending' && (!row.prepared || digest(row.prepared) === digest(prepared))
        ? { ...row, prepared }
        : null
    );
  }
  started(work: AutomationWork, executionId: string) {
    if (!executionId.trim()) throw new Error('Execution authority must return a real ID');
    return this.mutate(work, (row) =>
      row.run.status === 'pending' && row.prepared
        ? {
            ...row,
            run: {
              ...row.run,
              status: 'running',
              agentExecutionId: executionId,
              startedAt: row.run.startedAt ?? this.now().toISOString()
            },
            leaseUntil: null,
            availableAt: this.now().getTime()
          }
        : null
    );
  }
  finish(
    work: AutomationWork,
    status: 'succeeded' | 'failed' | 'skipped',
    reason: string | null = null
  ) {
    if (reason && reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    return this.mutate(work, (row) =>
      ['pending', 'running'].includes(row.run.status) &&
      (status !== 'succeeded' || (row.run.status === 'running' && !!row.run.agentExecutionId))
        ? {
            ...row,
            run: { ...row.run, status, reason, finishedAt: this.now().toISOString() },
            leaseUntil: null
          }
        : null
    );
  }
  release(work: AutomationWork, delayMs: number) {
    if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 86_400_000)
      throw new Error('Invalid automation retry delay');
    return this.mutate(work, (row) =>
      ['pending', 'running'].includes(row.run.status)
        ? { ...row, leaseUntil: null, availableAt: this.now().getTime() + delayMs }
        : null
    );
  }
  async settleCanceling(id: string, reason: string) {
    if (reason.length > 500) throw new Error('Automation reason exceeds 500 characters');
    return this.db.coordinate('automation', async () => {
      const found = (await this.db.query('SELECT facts FROM automation_runs WHERE id=?', [id]))
        .rows[0];
      const row = found ? (JSON.parse(String(found.facts)) as StoredRun) : undefined;
      if (
        !row ||
        row.run.status !== 'running' ||
        (row.leaseUntil !== null && row.leaseUntil > this.now().getTime())
      )
        return false;
      await this.db.transaction([
        this.updateRun(
          {
            ...row,
            run: { ...row.run, status: 'failed', reason, finishedAt: this.now().toISOString() },
            leaseUntil: null
          },
          row
        )
      ]);
      return true;
    });
  }
  async nextWorkAt(after?: number): Promise<number | null> {
    let earliest: number | null = null;
    const push = (value: number | null | undefined) => {
      if (
        value !== null &&
        value !== undefined &&
        Number.isFinite(value) &&
        (after === undefined || value > after)
      ) {
        earliest = earliest === null ? value : Math.min(earliest, value);
      }
    };
    const parseIso = (value: unknown) => {
      if (typeof value !== 'string') return;
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) push(ms);
    };
    const afterIso = after === undefined ? null : new Date(after).toISOString();
    const canonical = (
      await this.db.query(
        `SELECT ${nextDueAtUtcExpr} AS next_due_at FROM automation_tasks
         WHERE ${activeTaskWhere}
           AND ${nextDueAtUtcExpr} IS NOT NULL
           AND (? IS NULL OR ${nextDueAtUtcExpr} > ?)
         ORDER BY ${nextDueAtUtcExpr}, id
         LIMIT 1`,
        [afterIso, afterIso]
      )
    ).rows[0];
    if (canonical) parseIso(canonical.next_due_at);
    const { rows: legacy } = await this.db.query(
      `SELECT facts FROM automation_tasks WHERE ${legacyDueWhere}`
    );
    for (const { facts } of legacy) {
      const task = parseNonSqlJson<StoredTask>(facts);
      if (task?.enabled && !task.deleted && typeof task.nextDueAt === 'string') {
        parseIso(task.nextDueAt);
      }
    }
    for (const task of await this.nonSqlTasks()) {
      if (task?.enabled && !task.deleted && typeof task.nextDueAt === 'string') {
        parseIso(task.nextDueAt);
      }
    }
    const leaseUntilExpr =
      "CASE WHEN json_valid(facts) AND json_type(facts, '$.leaseUntil') IN ('integer', 'real') THEN json_extract(facts, '$.leaseUntil') END";
    const nextRunExpr = `max(${availableAtExpr}, coalesce(${leaseUntilExpr}, ${availableAtExpr}))`;
    const runRow = (
      await this.db.query(
        `SELECT ${nextRunExpr} AS available_at FROM automation_runs
         WHERE ${jsonFieldExpr('facts', '$.run.status')} IN ('pending', 'running')
           AND ${availableAtExpr} IS NOT NULL
           AND (${jsonType('$.leaseUntil')} = 'null' OR ${jsonType('$.leaseUntil')} IN ('integer', 'real'))
           AND (? IS NULL OR ${nextRunExpr} > ?)
         ORDER BY ${nextRunExpr}, id
         LIMIT 1`,
        [after ?? null, after ?? null]
      )
    ).rows[0];
    if (runRow) {
      push(normalizeAvailableAt(runRow.available_at as number | null | undefined));
    }
    for (const fallback of await this.nonSqlRuns(undefined, true)) {
      const availableAt = normalizeAvailableAt(fallback.availableAt);
      const validLease =
        fallback.leaseUntil === null ||
        (typeof fallback.leaseUntil === 'number' && Number.isFinite(fallback.leaseUntil));
      if (isActiveRun(fallback) && availableAt !== null && validLease) {
        const deadline =
          typeof fallback.leaseUntil === 'number'
            ? Math.max(availableAt, fallback.leaseUntil)
            : availableAt;
        push(deadline);
      }
    }
    return earliest;
  }
}
