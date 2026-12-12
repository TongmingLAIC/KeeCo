import { createHash } from 'node:crypto';
import { sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { SqlAutomationStore, type AutomationRunProjection } from './store.js';

// The expressions of steps 2 and 3, whose recorded checksums cover their exact text.
const jsonFieldExpr = (column: string, path: string) =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
const jsonType = (path: string) =>
  `CASE WHEN json_valid(facts) THEN json_type(facts, '${path}') END`;
const nextDueAtField = "json_extract(facts, '$.nextDueAt')";
const dueYear = `substr(${nextDueAtField}, 1, 4)`;
const dueMonth = `substr(${nextDueAtField}, 6, 2)`;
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
const runCreatedAtExpr = jsonFieldExpr('facts', '$.run.createdAt');

const EPOCH = '1970-01-01T00:00:00.000Z';
/**
 * Columns replace the JSON records. Each task keeps its row as a hidden
 * placeholder, so the rows that reference it stay valid, until its record is
 * converted from `automation_legacy_records` after the step; a record that
 * cannot be read stays there.
 */
const relationalSteps = [
  `CREATE TABLE automation_tasks_relational(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL, definition TEXT NOT NULL, definition_digest TEXT NOT NULL,
    version INTEGER NOT NULL, enabled INTEGER NOT NULL, next_due_at TEXT, last_run_at TEXT,
    deleted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, execution_scope TEXT,
    agent_id TEXT, target_session_id TEXT, schedule_kind TEXT,
    UNIQUE(tenant_id, owner_user_id, id))`,
  `INSERT INTO automation_tasks_relational(id, tenant_id, owner_user_id, definition,
    definition_digest, version, enabled, deleted_at, created_at, updated_at)
    SELECT id, tenant_id, owner_user_id, '{}', '', 1, 0, '${EPOCH}', '${EPOCH}', '${EPOCH}'
      FROM automation_tasks`,
  `CREATE TABLE automation_legacy_records(kind TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT,
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, scheduled_at TEXT, facts TEXT NOT NULL,
    PRIMARY KEY(kind, id))`,
  `INSERT INTO automation_legacy_records(kind, id, tenant_id, owner_user_id, facts)
    SELECT 'task', id, tenant_id, owner_user_id, facts FROM automation_tasks`,
  `INSERT INTO automation_legacy_records(kind, id, task_id, tenant_id, owner_user_id, scheduled_at, facts)
    SELECT 'run', id, task_id, tenant_id, owner_user_id, scheduled_at, facts FROM automation_runs`,
  'DROP TABLE automation_runs',
  'DROP TABLE automation_tasks',
  'ALTER TABLE automation_tasks_relational RENAME TO automation_tasks',
  `CREATE TABLE automation_runs(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES automation_tasks(id),
    status TEXT NOT NULL, scheduled_at TEXT NOT NULL, input TEXT NOT NULL, prepared TEXT,
    agent_execution_id TEXT, reason TEXT, fence INTEGER NOT NULL, attempts INTEGER NOT NULL,
    lease_until TEXT, available_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
    created_at TEXT NOT NULL, execution_scope TEXT,
    facts TEXT GENERATED ALWAYS AS (json_object('run', json_object('status', status),
      'input', CASE WHEN json_valid(input) THEN json(input) END,
      'prepared', CASE WHEN json_valid(prepared) THEN json(prepared) END)) VIRTUAL,
    UNIQUE(task_id, scheduled_at))`,
  'CREATE INDEX automation_tasks_owner_created ON automation_tasks(tenant_id, owner_user_id, created_at, id)',
  'CREATE INDEX automation_tasks_due ON automation_tasks(next_due_at, id)',
  'CREATE INDEX automation_runs_available ON automation_runs(available_at, id)',
  'CREATE INDEX automation_runs_owner_created ON automation_runs(tenant_id, owner_user_id, created_at, id)',
  'CREATE INDEX automation_runs_task_status ON automation_runs(task_id, status)',
  'ALTER TABLE automation_write_receipts RENAME COLUMN command_key TO idempotency_key'
].map((sql) => ({ sql }));

/** A SQLite host creates the automation schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAutomationStore(
  db: SqliteDatabase,
  options: { now?: () => Date; project?: AutomationRunProjection } = {}
): Promise<SqlAutomationStore> {
  const engine = sqliteEngine(db);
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
      },
      { version: 4, rebuild: true, statements: relationalSteps },
      // The relational columns are read directly; the JSON view has no reader left.
      { version: 5, statements: [{ sql: 'ALTER TABLE automation_runs DROP COLUMN facts' }] }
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
    await convertLegacyRecords(engine);
  });
  return new SqlAutomationStore(engine, options);
}

const TASK_FIELDS = [
  'id',
  'tenantId',
  'ownerUserId',
  'version',
  'definitionDigest',
  'nextDueAt',
  'lastRunAt',
  'createdAt',
  'updatedAt',
  'deleted'
];
const STATUSES = ['pending', 'running', 'succeeded', 'failed', 'skipped'];

/** The instant a text or, for epoch milliseconds, a number names, as canonical UTC text. */
function instant(value: unknown, epoch = false): string | undefined {
  const ms =
    typeof value === 'string' && !epoch
      ? Date.parse(value)
      : typeof value === 'number' && epoch
        ? value
        : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}
const optionalInstant = (value: unknown, epoch = false) =>
  value == null ? null : instant(value, epoch);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const parsed = (facts: unknown) => {
  try {
    return record(JSON.parse(String(facts)));
  } catch {
    return undefined;
  }
};

function taskColumns(facts: unknown) {
  const task = parsed(facts);
  if (!task) return null;
  // A cursor that names no instant was never due, and stays so.
  const nextDueAt = instant(task['nextDueAt']) ?? null;
  const lastRunAt = instant(task['lastRunAt']) ?? null;
  const createdAt = instant(task['createdAt']);
  const updatedAt = instant(task['updatedAt']);
  const schedule = record(task['schedule']);
  if (
    typeof task['definitionDigest'] !== 'string' ||
    !Number.isSafeInteger(task['version']) ||
    (task['version'] as number) < 1 ||
    typeof task['enabled'] !== 'boolean' ||
    typeof schedule?.['kind'] !== 'string' ||
    !createdAt ||
    !updatedAt
  )
    return null;
  const definition = Object.fromEntries(
    Object.entries(task).filter(([field]) => !TASK_FIELDS.includes(field))
  );
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return [
    JSON.stringify(definition),
    task['definitionDigest'] as string,
    task['version'] as number,
    task['enabled'] ? 1 : 0,
    nextDueAt,
    lastRunAt,
    task['deleted'] === true ? updatedAt : null,
    createdAt,
    updatedAt,
    text(definition['agentId']),
    text(definition['targetSessionId']),
    schedule['kind'] as string
  ];
}

function runColumns(row: Record<string, unknown>) {
  const facts = parsed(row['facts']);
  const run = record(facts?.['run']);
  const input = record(facts?.['input']);
  const prepared = facts?.['prepared'];
  const scheduledAt = instant(row['scheduled_at']);
  const createdAt = instant(run?.['createdAt']);
  const startedAt = optionalInstant(run?.['startedAt']);
  const finishedAt = optionalInstant(run?.['finishedAt']);
  // A run without these was never claimable; it stays held rather than become so.
  const leaseUntil =
    facts && 'leaseUntil' in facts ? optionalInstant(facts['leaseUntil'], true) : undefined;
  const availableAt =
    facts && 'availableAt' in facts ? instant(facts['availableAt'] ?? 0, true) : undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  if (
    !facts ||
    !run ||
    !input ||
    (prepared !== null && !record(prepared)) ||
    !STATUSES.includes(run['status'] as string) ||
    !Number.isSafeInteger(facts['fence']) ||
    !Number.isSafeInteger(facts['attempts']) ||
    !scheduledAt ||
    !createdAt ||
    !availableAt ||
    startedAt === undefined ||
    finishedAt === undefined ||
    leaseUntil === undefined
  )
    return null;
  return [
    String(row['id']),
    String(row['tenant_id']),
    String(row['owner_user_id']),
    String(row['task_id']),
    run['status'] as string,
    scheduledAt,
    JSON.stringify(input),
    prepared === null ? null : JSON.stringify(prepared),
    text(run['agentExecutionId']),
    text(run['reason']),
    facts['fence'] as number,
    facts['attempts'] as number,
    leaseUntil,
    availableAt,
    startedAt,
    finishedAt,
    createdAt
  ];
}

/** Each record converts in its own transaction; one that cannot be read or stored stays held. */
async function convertLegacyRecords(engine: StorageEngine): Promise<void> {
  const held = async (kind: 'task' | 'run', after: string) =>
    (
      await engine.query(
        'SELECT * FROM automation_legacy_records WHERE kind=? AND id>? ORDER BY id LIMIT 100',
        [kind, after]
      )
    ).rows;
  const release = (kind: string, id: unknown) => ({
    sql: 'DELETE FROM automation_legacy_records WHERE kind=? AND id=?',
    params: [kind, String(id)]
  });
  for (
    let page = await held('task', '');
    page.length;
    page = await held('task', String(page.at(-1)!['id']))
  ) {
    for (const row of page) {
      const columns = taskColumns(row['facts']);
      if (!columns) continue;
      await engine
        .transaction([
          {
            sql: `UPDATE automation_tasks SET definition=?,definition_digest=?,version=?,enabled=?,
              next_due_at=?,last_run_at=?,deleted_at=?,created_at=?,updated_at=?,agent_id=?,
              target_session_id=?,schedule_kind=? WHERE id=?`,
            params: [...columns, String(row['id'])],
            expectRows: 1
          },
          release('task', row['id'])
        ])
        .catch(() => undefined);
    }
  }
  for (
    let page = await held('run', '');
    page.length;
    page = await held('run', String(page.at(-1)!['id']))
  ) {
    for (const row of page) {
      const columns = runColumns(row);
      if (!columns) continue;
      await engine
        .transaction([
          {
            sql: `INSERT INTO automation_runs(id,tenant_id,owner_user_id,task_id,status,scheduled_at,
              input,prepared,agent_execution_id,reason,fence,attempts,lease_until,available_at,
              started_at,finished_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            params: columns
          },
          release('run', row['id'])
        ])
        .catch(() => undefined);
    }
  }
}
