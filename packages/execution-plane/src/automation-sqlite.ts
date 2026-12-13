import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { SqlAutomationExecutionRecords } from './automation.js';

const text = (path: string) =>
  `CASE WHEN json_valid(record) THEN CASE WHEN json_type(record, '$.${path}') = 'text' THEN json_extract(record, '$.${path}') END END`;
const readable = `CASE WHEN json_valid(record) THEN ${[
  'id',
  'ownerUserId',
  'nativeRunId',
  'workspaceId',
  'triggerId',
  'triggerKind',
  'createdAt'
]
  .map((path) => `coalesce(json_type(record, '$.${path}'), '') = 'text'`)
  .join(' AND ')} ELSE 0 END`;
const EPOCH = '1970-01-01T00:00:00.000Z';

/**
 * Columns replace the JSON record, which stays readable as a generated
 * column. Every original record is kept in `automation_executions_v1`; one
 * that cannot be read keeps its occurrence with '' references, which match no
 * Run, so the occurrence is never recorded again.
 */
const relationalSteps = [
  'ALTER TABLE automation_executions RENAME TO automation_executions_v1',
  `CREATE TABLE automation_executions(occurrence_id TEXT NOT NULL PRIMARY KEY, id TEXT NOT NULL,
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, native_run_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, agent_id TEXT, revision_id TEXT, revision_digest TEXT,
    behavior_digest TEXT, trigger_id TEXT NOT NULL, trigger_kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    record TEXT GENERATED ALWAYS AS (json_object('id', id, 'tenantId', tenant_id,
      'ownerUserId', owner_user_id, 'nativeRunId', native_run_id, 'workspaceId', workspace_id,
      'agent', CASE WHEN agent_id IS NOT NULL THEN json_object('agentId', agent_id,
        'revisionId', revision_id, 'revisionDigest', revision_digest,
        'behaviorDigest', behavior_digest) END,
      'triggerId', trigger_id, 'triggerKind', trigger_kind, 'createdAt', created_at)) VIRTUAL)`,
  `INSERT INTO automation_executions(occurrence_id, id, tenant_id, owner_user_id, native_run_id,
    workspace_id, agent_id, revision_id, revision_digest, behavior_digest, trigger_id,
    trigger_kind, created_at)
    SELECT occurrence_id, ${text('id')}, tenant_id, ${text('ownerUserId')}, ${text('nativeRunId')},
      ${text('workspaceId')}, ${text('agent.agentId')}, ${text('agent.revisionId')},
      ${text('agent.revisionDigest')}, ${text('agent.behaviorDigest')}, ${text('triggerId')},
      ${text('triggerKind')}, ${text('createdAt')}
      FROM automation_executions_v1 WHERE ${readable}`,
  `INSERT INTO automation_executions(occurrence_id, id, tenant_id, owner_user_id, native_run_id,
    workspace_id, trigger_id, trigger_kind, created_at)
    SELECT occurrence_id, '', tenant_id, '', '', '', '', '', '${EPOCH}'
      FROM automation_executions_v1 WHERE NOT (${readable})`
].map((sql) => ({ sql }));

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAutomationExecutionRecords(
  db: SqliteDatabase
): Promise<SqlAutomationExecutionRecords> {
  await db.coordinate('automation-executions:initialize', () =>
    applyDomainMigrations(db, 'automation-executions', [
      {
        version: 1,
        statements: [
          {
            sql: 'CREATE TABLE automation_executions(occurrence_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,record TEXT NOT NULL)'
          }
        ]
      },
      { version: 2, statements: relationalSteps },
      // Readers use the columns; the original records stay in automation_executions_v1.
      { version: 3, statements: [{ sql: 'ALTER TABLE automation_executions DROP COLUMN record' }] }
    ])
  );
  return new SqlAutomationExecutionRecords(sqliteEngine(db));
}
