import { newEntityId } from '@keeco/ids';
import {
  applyDomainMigrations,
  defineTable,
  ownsExecution,
  sqliteEngine,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage';
import {
  assertWorkflowClaimOptions,
  replayWorkflowExecution,
  workflowExecutionRecord,
  type WorkflowExecutionStore,
  type WorkflowExecutionListFilter,
  type WorkflowExecutionUsage,
  type CreateWorkflowExecution,
  type WorkflowExecutionClaim,
  type WorkflowExecutionOutcome
} from './workflow-execution-store.js';

export const workflowExecutionsTable = defineTable({
  name: 'workflow_executions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workflow_id: { type: 'text' },
    runtime_authority: { type: 'text' },
    runtime_revision_id: { type: 'text' },
    runtime_revision_digest: { type: 'text' },
    workflow_plan_digest: { type: 'text' },
    trigger_id: { type: 'text' },
    trigger_kind: { type: 'text' },
    created_by: { type: 'text' },
    input: { type: 'json', nullable: true },
    status: { type: 'text' },
    agent_run_id: { type: 'text' },
    claimed_at: { type: 'timestamp', nullable: true },
    claimed_by: { type: 'text' },
    cancel_requested_at: { type: 'timestamp', nullable: true },
    deadline: { type: 'timestamp', nullable: true },
    failure_code: { type: 'text' },
    output: { type: 'json', nullable: true },
    output_digest: { type: 'text' },
    delivery_key: { type: 'text' },
    parent_run_id: { type: 'text' },
    execution_scope: { type: 'text', nullable: true },
    version: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  indexes: [
    {
      name: 'workflow_executions_owner_page',
      columns: ['tenant_id', 'created_by', 'created_at', 'id']
    }
  ]
});

// JSON is read as its text so a scalar input or output keeps its JSON form on every engine.
const columns = (alias = '') =>
  Object.keys(workflowExecutionsTable.columns)
    .map((name) =>
      name === 'input' || name === 'output'
        ? `CAST(${alias}${name} AS TEXT) AS ${name}`
        : `${alias}${name}`
    )
    .join(',');
const CLAIMABLE = `agent_run_id='' AND (status='pending' OR (status='running' AND claimed_at IS NOT NULL AND claimed_at<?))`;

/**
 * A claim, run attachment, claim release and settlement apply only to rows of
 * the engine's execution scope; a stale worker is fenced by its exact
 * `claimed_by` and `claimed_at`.
 */
export class SqlWorkflowExecutionStore implements WorkflowExecutionStore {
  constructor(private readonly engine: StorageEngine) {}
  private owns() {
    return ownsExecution(this.engine, 'execution_scope');
  }
  async create(input: CreateWorkflowExecution) {
    const now = new Date().toISOString();
    const result = await this.engine.query(
      `INSERT INTO workflow_executions (id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,workflow_plan_digest,trigger_id,trigger_kind,created_by,input,delivery_key,parent_run_id,execution_scope,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING ${columns()}`,
      [
        newEntityId(),
        input.tenantId,
        input.workflowId,
        input.runtimeAuthority,
        input.runtimeRevisionId,
        input.runtimeRevisionDigest,
        input.workflowPlanDigest,
        input.triggerId,
        input.triggerKind,
        input.createdBy,
        JSON.stringify(input.input ?? null),
        input.deliveryKey ?? '',
        input.parentRunId ?? '',
        this.engine.executionScope,
        now,
        now
      ]
    );
    if (result.rows[0])
      return { execution: workflowExecutionRecord(result.rows[0]), created: true };
    return replayWorkflowExecution(
      input.deliveryKey ? await this.findDelivery(input.tenantId, input.deliveryKey) : null,
      input
    );
  }
  async get(tenantId: string, id: string) {
    const row = (
      await this.engine.query(
        `SELECT ${columns()} FROM workflow_executions WHERE tenant_id=? AND id=?`,
        [tenantId, id]
      )
    ).rows[0];
    return row ? workflowExecutionRecord(row) : null;
  }
  async listOwned(
    tenantId: string,
    userId: string,
    limit: number,
    filter: WorkflowExecutionListFilter = {}
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('Invalid workflow list limit');
    const values: EngineValue[] = [tenantId, userId];
    const predicates = ['e.tenant_id=?', 'e.created_by=?'];
    if (filter.beforeId) {
      // Read the cursor timestamp in the database, preserving PostgreSQL sub-millisecond precision.
      predicates.push(
        '(e.created_at,e.id) < (SELECT c.created_at,c.id FROM workflow_executions c WHERE c.tenant_id=e.tenant_id AND c.created_by=e.created_by AND c.id=?)'
      );
      values.push(filter.beforeId);
    }
    if (filter.runtimeRevisionId) {
      predicates.push('e.runtime_revision_id=?');
      values.push(filter.runtimeRevisionId);
    }
    if (filter.status) {
      predicates.push('e.status=?');
      values.push(
        filter.status === 'queued'
          ? 'pending'
          : filter.status === 'cancelling'
            ? 'running'
            : filter.status
      );
      if (filter.status === 'running') predicates.push('e.cancel_requested_at IS NULL');
      if (filter.status === 'cancelling') predicates.push('e.cancel_requested_at IS NOT NULL');
    }
    const result = await this.engine.query(
      `SELECT ${columns('e.')} FROM workflow_executions e WHERE ${predicates.join(' AND ')} ORDER BY e.created_at DESC,e.id DESC LIMIT ?`,
      [...values, limit]
    );
    return result.rows.map((row) => workflowExecutionRecord(row));
  }
  async findDelivery(tenantId: string, deliveryKey: string) {
    if (!deliveryKey) return null;
    const row = (
      await this.engine.query(
        `SELECT ${columns()} FROM workflow_executions WHERE tenant_id=? AND delivery_key=?`,
        [tenantId, deliveryKey]
      )
    ).rows[0];
    return row ? workflowExecutionRecord(row) : null;
  }
  async countSubtasks(tenantId: string, parentRunId: string) {
    const row = (
      await this.engine.query(
        'SELECT count(*) AS count FROM workflow_executions WHERE tenant_id=? AND parent_run_id=?',
        [tenantId, parentRunId]
      )
    ).rows[0];
    return Number(row?.['count'] ?? 0);
  }
  async usageByWorkflow(tenantId: string, workflowIds: readonly string[]) {
    const usage = new Map<string, WorkflowExecutionUsage>();
    const ids = [...new Set(workflowIds)].filter((id) => id.length > 0);
    if (ids.length === 0) return usage;
    const result = await this.engine.query(
      `SELECT workflow_id,
         count(*) AS total,
         sum(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
         sum(CASE WHEN status IN ('pending','running') THEN 1 ELSE 0 END) AS active
       FROM workflow_executions WHERE tenant_id=? AND workflow_id IN (${ids.map(() => '?').join(',')})
       GROUP BY workflow_id`,
      [tenantId, ...ids]
    );
    for (const row of result.rows) {
      usage.set(String(row['workflow_id']), {
        total: Number(row['total'] ?? 0),
        failed: Number(row['failed'] ?? 0),
        active: Number(row['active'] ?? 0)
      });
    }
    return usage;
  }
  /** Claimers take turns, and the claim re-checks each row it changes, so no row is claimed twice. */
  async claimPending(input: { workerId: string; now?: Date; staleClaimMs: number; limit: number }) {
    assertWorkflowClaimOptions(input);
    const now = (input.now ?? new Date()).toISOString();
    const stale = new Date(Date.parse(now) - input.staleClaimMs).toISOString();
    const owns = this.owns();
    return this.engine.transact(async (tx) => {
      await tx.lock('workflow-executions:claim');
      const result = await tx.query(
        `UPDATE workflow_executions SET status='running',claimed_at=?,claimed_by=?,version=version+1,updated_at=?
         WHERE id IN (SELECT id FROM workflow_executions WHERE ${owns.sql} AND ${CLAIMABLE}
           ORDER BY created_at,id LIMIT ?)
         AND ${owns.sql} AND ${CLAIMABLE} RETURNING ${columns()}`,
        [now, input.workerId, now, ...owns.params, stale, input.limit, ...owns.params, stale]
      );
      return result.rows.map((row) => workflowExecutionRecord(row));
    });
  }
  async attachRun(claim: WorkflowExecutionClaim, runId: string) {
    if (!claim.claimedAt || !runId) return false;
    const owns = this.owns();
    const result = await this.engine.query(
      `UPDATE workflow_executions SET agent_run_id=?,version=version+1,updated_at=?
       WHERE tenant_id=? AND id=? AND agent_run_id='' AND status='running' AND claimed_by=? AND claimed_at=? AND ${owns.sql}`,
      [
        runId,
        new Date().toISOString(),
        claim.tenantId,
        claim.id,
        claim.claimedBy,
        claim.claimedAt,
        ...owns.params
      ]
    );
    return result.changes === 1;
  }
  async finishClaim(
    claim: WorkflowExecutionClaim,
    outcome: { status: 'failed' | 'cancelled'; failureCode?: string }
  ) {
    if (!claim.claimedAt) return false;
    const owns = this.owns();
    const result = await this.engine.query(
      `UPDATE workflow_executions SET status=?,failure_code=?,version=version+1,updated_at=?
       WHERE tenant_id=? AND id=? AND agent_run_id='' AND status='running' AND claimed_by=? AND claimed_at=? AND ${owns.sql}`,
      [
        outcome.status,
        outcome.failureCode ?? '',
        new Date().toISOString(),
        claim.tenantId,
        claim.id,
        claim.claimedBy,
        claim.claimedAt,
        ...owns.params
      ]
    );
    return result.changes === 1;
  }
  async listActive(limit: number, beforeId?: string) {
    const owns = this.owns();
    return (
      await this.engine.query(
        `SELECT ${columns()} FROM workflow_executions WHERE ${owns.sql} AND agent_run_id<>'' AND status IN ('pending','running')
         ${beforeId ? 'AND id<?' : ''} ORDER BY id DESC LIMIT ?`,
        [...owns.params, ...(beforeId ? [beforeId] : []), limit]
      )
    ).rows.map((row) => workflowExecutionRecord(row));
  }
  async listCancellationRequests(limit: number, afterId?: string) {
    const owns = this.owns();
    return (
      await this.engine.query(
        `SELECT ${columns()} FROM workflow_executions WHERE ${owns.sql} AND agent_run_id<>'' AND status IN ('pending','running') AND cancel_requested_at IS NOT NULL
         ${afterId ? 'AND (cancel_requested_at,id) > (SELECT cancel_requested_at,id FROM workflow_executions WHERE id=?)' : ''}
         ORDER BY cancel_requested_at,id LIMIT ?`,
        [...owns.params, ...(afterId ? [afterId] : []), limit]
      )
    ).rows.map((row) => workflowExecutionRecord(row));
  }
  async requestCancel(tenantId: string, id: string) {
    const now = new Date().toISOString();
    const row = (
      await this.engine.query(
        `UPDATE workflow_executions SET version=version+CASE WHEN cancel_requested_at IS NULL THEN 1 ELSE 0 END,
       updated_at=CASE WHEN cancel_requested_at IS NULL THEN ? ELSE updated_at END,cancel_requested_at=COALESCE(cancel_requested_at,?)
       WHERE tenant_id=? AND id=? AND status IN ('pending','running') RETURNING ${columns()}`,
        [now, now, tenantId, id]
      )
    ).rows[0];
    return row ? workflowExecutionRecord(row) : null;
  }
  async settle(outcome: WorkflowExecutionOutcome) {
    const owns = this.owns();
    const result = await this.engine.query(
      `UPDATE workflow_executions SET status=?,output=?,output_digest=?,failure_code=?,version=version+1,updated_at=?
       WHERE tenant_id=? AND id=? AND version=? AND agent_run_id<>'' AND status IN ('pending','running') AND ${owns.sql}`,
      [
        outcome.status,
        JSON.stringify(outcome.output ?? null),
        outcome.outputDigest ?? '',
        outcome.failureCode ?? '',
        new Date().toISOString(),
        outcome.tenantId,
        outcome.id,
        outcome.expectedVersion,
        ...owns.params
      ]
    );
    return result.changes === 1;
  }
}

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteWorkflowExecutionStore(
  db: SqliteDatabase
): Promise<SqlWorkflowExecutionStore> {
  await db.coordinate('schema:workflow-executions', () =>
    applyDomainMigrations(db, 'workflow-executions', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE IF NOT EXISTS workflow_executions (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,
      runtime_authority TEXT NOT NULL CHECK(runtime_authority IN ('debug','production')),
      runtime_revision_id TEXT NOT NULL,runtime_revision_digest TEXT NOT NULL,workflow_plan_digest TEXT NOT NULL,
      trigger_id TEXT NOT NULL,trigger_kind TEXT NOT NULL,created_by TEXT NOT NULL,input TEXT NOT NULL CHECK(json_valid(input)),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed','cancelled')),
      agent_run_id TEXT NOT NULL DEFAULT '',claimed_at TEXT,claimed_by TEXT NOT NULL DEFAULT '',cancel_requested_at TEXT,
      failure_code TEXT NOT NULL DEFAULT '',output TEXT CHECK(output IS NULL OR json_valid(output)),output_digest TEXT NOT NULL DEFAULT '',
      delivery_key TEXT NOT NULL DEFAULT '',parent_run_id TEXT NOT NULL DEFAULT '',version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`
          },
          {
            sql: `CREATE UNIQUE INDEX IF NOT EXISTS workflow_executions_delivery_key ON workflow_executions(tenant_id,delivery_key) WHERE delivery_key<>''`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS workflow_executions_claim ON workflow_executions(status,created_at) WHERE agent_run_id=''`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS workflow_executions_parent ON workflow_executions(tenant_id,parent_run_id) WHERE parent_run_id<>''`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS workflow_executions_active ON workflow_executions(status,updated_at) WHERE agent_run_id<>''`
          }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: 'CREATE INDEX IF NOT EXISTS workflow_executions_owner_page ON workflow_executions(tenant_id,created_by,created_at DESC,id DESC)'
          }
        ]
      },
      {
        // The Web host's columns: a deadline, the execution scope, and an input legacy rows may lack.
        version: 3,
        statements: [
          {
            sql: `CREATE TABLE workflow_executions_v3 (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workflow_id TEXT NOT NULL,
      runtime_authority TEXT NOT NULL CHECK(runtime_authority IN ('debug','production')),
      runtime_revision_id TEXT NOT NULL,runtime_revision_digest TEXT NOT NULL,workflow_plan_digest TEXT NOT NULL,
      trigger_id TEXT NOT NULL,trigger_kind TEXT NOT NULL,created_by TEXT NOT NULL,input TEXT CHECK(input IS NULL OR json_valid(input)),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed','cancelled')),
      agent_run_id TEXT NOT NULL DEFAULT '',claimed_at TEXT,claimed_by TEXT NOT NULL DEFAULT '',cancel_requested_at TEXT,deadline TEXT,
      failure_code TEXT NOT NULL DEFAULT '',output TEXT CHECK(output IS NULL OR json_valid(output)),output_digest TEXT NOT NULL DEFAULT '',
      delivery_key TEXT NOT NULL DEFAULT '',parent_run_id TEXT NOT NULL DEFAULT '',execution_scope TEXT,version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`
          },
          {
            sql: `INSERT INTO workflow_executions_v3 (id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,workflow_plan_digest,trigger_id,trigger_kind,created_by,input,status,agent_run_id,claimed_at,claimed_by,cancel_requested_at,failure_code,output,output_digest,delivery_key,parent_run_id,version,created_at,updated_at)
      SELECT id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,workflow_plan_digest,trigger_id,trigger_kind,created_by,input,status,agent_run_id,claimed_at,claimed_by,cancel_requested_at,failure_code,output,output_digest,delivery_key,parent_run_id,version,created_at,updated_at
      FROM workflow_executions`
          },
          { sql: 'DROP TABLE workflow_executions' },
          { sql: 'ALTER TABLE workflow_executions_v3 RENAME TO workflow_executions' },
          {
            sql: `CREATE UNIQUE INDEX workflow_executions_delivery_key ON workflow_executions(tenant_id,delivery_key) WHERE delivery_key<>''`
          },
          {
            sql: `CREATE INDEX workflow_executions_claim ON workflow_executions(status,created_at) WHERE agent_run_id=''`
          },
          {
            sql: `CREATE INDEX workflow_executions_parent ON workflow_executions(tenant_id,parent_run_id) WHERE parent_run_id<>''`
          },
          {
            sql: `CREATE INDEX workflow_executions_active ON workflow_executions(status,updated_at) WHERE agent_run_id<>''`
          },
          {
            sql: 'CREATE INDEX workflow_executions_owner_page ON workflow_executions(tenant_id,created_by,created_at DESC,id DESC)'
          }
        ],
        rebuild: true
      }
    ])
  );
  return new SqlWorkflowExecutionStore(sqliteEngine(db));
}
