import { isDeepStrictEqual } from 'node:util';
import { encodeGraphValue } from '@keeco/agent-runtime/graph';
import {
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import type { GraphWaitFacts, GraphWaitState } from './graph-waits.js';
import {
  workflowWaitRecord,
  workflowEffectRecord,
  workflowEffectResolution,
  type WorkflowInteractionStore,
  type WorkflowWaitRecord,
  type WorkflowWaitUpdate,
  type WorkflowEffectRecord,
  type WorkflowEffectResolution
} from './workflow-interaction-store.js';

export const workflowRuntimeWaitsTable = defineTable({
  name: 'workflow_runtime_waits',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    request_key: { type: 'text' },
    node_id: { type: 'text' },
    node_kind: { type: 'text' },
    path_id: { type: 'text' },
    kind: { type: 'text' },
    status: { type: 'text' },
    not_before: { type: 'timestamp' },
    deadline: { type: 'timestamp' },
    configuration: { type: 'json' },
    input: { type: 'json' },
    payload: { type: 'json', nullable: true },
    signal_key: { type: 'text', nullable: true },
    signal_digest: { type: 'text', nullable: true },
    decisions: { type: 'json' },
    decided_by: { type: 'text', nullable: true },
    version: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['run_id', 'request_key']]
});

const effectEvidenceColumns = {
  tenant_id: { type: 'text' },
  run_id: { type: 'text' },
  call_id: { type: 'text' },
  generation: { type: 'integer' },
  resolution_key: { type: 'text' },
  intent_digest: { type: 'text' },
  outcome: { type: 'text' },
  request_digest: { type: 'text' },
  provider_ref: { type: 'text' },
  receipt_ref: { type: 'text' },
  receipt_digest: { type: 'text' },
  reason: { type: 'text' },
  resolved_by: { type: 'text' },
  created_at: { type: 'timestamp' }
} as const;

export const workflowEffectResolutionsTable = defineTable({
  name: 'workflow_effect_resolutions',
  columns: { ...effectEvidenceColumns, result: { type: 'json', nullable: true } },
  unique: [
    ['call_id', 'generation'],
    ['tenant_id', 'run_id', 'resolution_key']
  ]
});

export const workflowEffectAttestationsTable = defineTable({
  name: 'workflow_effect_attestations',
  columns: effectEvidenceColumns,
  unique: [
    ['call_id', 'generation'],
    ['tenant_id', 'run_id', 'resolution_key']
  ]
});

// JSON is read as its text so a scalar keeps its JSON form on every engine.
const waitColumns = (alias: string) =>
  Object.keys(workflowRuntimeWaitsTable.columns)
    .map((name) =>
      workflowRuntimeWaitsTable.columns[name as keyof typeof workflowRuntimeWaitsTable.columns]
        .type === 'json'
        ? `CAST(${alias}${name} AS TEXT) AS ${name}`
        : `${alias}${name}`
    )
    .join(',');
const latestAttempt = (call: string) =>
  `(SELECT a.target_id FROM agent_attempts a WHERE a.call_id=${call} ORDER BY a.dispatched_at DESC,a.id DESC LIMIT 1)`;
const effects = `SELECT c.id,c.run_id,c.status,c.generation,c.attempt_count,CAST(c.input AS TEXT) AS input,
 CAST(c.result AS TEXT) AS result,CAST(c.error AS TEXT) AS error,c.side_effect,c.created_at,c.updated_at,
 r.tenant_id,r.status AS run_status,r.lease_generation,${latestAttempt('c.id')} AS provider_ref,
 x.outcome AS resolved_outcome,v.outcome AS attested_outcome,v.reason AS attested_reason,v.receipt_ref AS attested_receipt,
 v.resolved_by AS attested_by,v.created_at AS attested_at FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id
 LEFT JOIN workflow_effect_resolutions x ON x.call_id=c.id AND x.generation=c.generation AND x.tenant_id=r.tenant_id
 LEFT JOIN workflow_effect_attestations v ON v.call_id=c.id AND v.generation=c.generation AND v.tenant_id=r.tenant_id`;

const parsed = (text: EngineValue | undefined): Record<string, unknown> | null => {
  if (typeof text !== 'string') return null;
  const value: unknown = JSON.parse(text);
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
};
/** The generation a wait was created for, or null when it predates the field. */
const waitGeneration = (configuration: EngineValue | undefined) => {
  const generation = parsed(configuration)?.runGeneration;
  return generation == null ? null : Number(generation);
};
/** Whether the run's driver is at its lease generation and still awaits `requestKey`. */
const awaitsRequest = (
  run: Record<string, EngineValue>,
  driverState: EngineValue | undefined,
  requestKey: string
) => {
  const state = parsed(driverState);
  const pending = state?.pending;
  return (
    Number(state?.generation) === Number(run.lease_generation) &&
    Array.isArray(pending) &&
    pending.some(
      (entry: unknown) =>
        !!entry && typeof entry === 'object' && (entry as { key?: unknown }).key === requestKey
    )
  );
};

/**
 * Waits and effect evidence subordinate to a Run. Every write that depends on
 * the Run's live state first writes the agent_runs row, which excludes the
 * Run's other writers until it commits; effect evidence also writes the call row.
 */
export class SqlWorkflowInteractionStore implements WorkflowInteractionStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly ready: () => Promise<void> = async () => {}
  ) {}
  initialize(): Promise<void> {
    return this.ready();
  }
  private async holdRun(tx: StorageTransaction, tenantId: string, runId: string) {
    return (
      await tx.query(
        `UPDATE agent_runs SET status=status WHERE id=? AND tenant_id=?
         RETURNING status,lease_generation,CAST(driver_state AS TEXT) AS driver_state`,
        [runId, tenantId]
      )
    ).rows[0];
  }
  async ensureAndPoll(facts: GraphWaitFacts, now: Date): Promise<GraphWaitState> {
    await this.ready();
    const at = now.toISOString();
    return this.engine.transact(async (tx) => {
      const run = await this.holdRun(tx, facts.tenant_id, facts.run_id);
      const key = [facts.run_id, facts.tenant_id, facts.request_key];
      if (run?.status === 'running') {
        await tx.query(
          `INSERT INTO workflow_runtime_waits
           (id,tenant_id,run_id,request_key,node_id,node_kind,path_id,kind,not_before,deadline,configuration,input,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,request_key) DO NOTHING`,
          [
            facts.id,
            facts.tenant_id,
            facts.run_id,
            facts.request_key,
            facts.node_id,
            facts.node_kind,
            facts.path_id,
            facts.kind,
            facts.not_before.toISOString(),
            facts.deadline.toISOString(),
            JSON.stringify(facts.configuration),
            encodeGraphValue(facts.input),
            at,
            at
          ]
        );
        await tx.query(
          `UPDATE workflow_runtime_waits SET status=CASE
           WHEN kind='timer' AND not_before<=? AND not_before<=deadline THEN 'signalled' ELSE 'timed_out' END,
           version=version+1,updated_at=? WHERE run_id=? AND tenant_id=? AND request_key=? AND status='pending'
           AND (deadline<=? OR (kind='timer' AND not_before<=?))`,
          [at, at, ...key, at, at]
        );
      } else
        await tx.query(
          `UPDATE workflow_runtime_waits SET status='cancelled',version=version+1,updated_at=?
           WHERE run_id=? AND tenant_id=? AND request_key=? AND status='pending'`,
          [at, ...key]
        );
      const row = (
        await tx.query(
          'SELECT status,CAST(payload AS TEXT) AS payload FROM workflow_runtime_waits WHERE run_id=? AND tenant_id=? AND request_key=?',
          key
        )
      ).rows[0];
      return row
        ? {
            status: String(row.status),
            payload: row.payload == null ? null : JSON.parse(String(row.payload))
          }
        : { status: 'cancelled', payload: null };
    });
  }
  async execution(tenantId: string, executionId: string) {
    await this.ready();
    const row = (
      await this.engine.query(
        'SELECT r.id FROM workflow_executions e JOIN agent_runs r ON r.id=e.agent_run_id AND r.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.id=?',
        [tenantId, executionId]
      )
    ).rows[0];
    return row ? { runId: String(row.id) } : null;
  }
  async wait(tenantId: string, id: string) {
    await this.ready();
    const row = (
      await this.engine.query(
        `SELECT ${waitColumns('w.')},r.status AS run_status,
         (SELECT e.id FROM workflow_executions e WHERE e.agent_run_id=w.run_id AND e.tenant_id=w.tenant_id ORDER BY e.id LIMIT 1) AS execution_id
         FROM workflow_runtime_waits w JOIN agent_runs r ON r.id=w.run_id AND r.tenant_id=w.tenant_id WHERE w.tenant_id=? AND w.id=?`,
        [tenantId, id]
      )
    ).rows[0];
    return row ? workflowWaitRecord(row) : null;
  }
  async updateWait(expected: WorkflowWaitRecord, update: WorkflowWaitUpdate, now: Date) {
    await this.ready();
    const at = now.toISOString();
    return this.engine.transact(async (tx) => {
      const run = await this.holdRun(tx, expected.tenant_id, expected.run_id);
      if (run?.status !== 'running' || !awaitsRequest(run, run.driver_state, expected.request_key))
        return false;
      const updated = await tx.query(
        `UPDATE workflow_runtime_waits SET status=?,payload=?,signal_key=?,signal_digest=?,
         decisions=?,decided_by=?,version=version+1,updated_at=?
         WHERE id=? AND tenant_id=? AND version=? AND status='pending' AND deadline>? AND run_id=? RETURNING id`,
        [
          update.status,
          JSON.stringify(update.payload),
          update.signal_key,
          update.signal_digest,
          JSON.stringify(update.decisions),
          update.decided_by,
          at,
          expected.id,
          expected.tenant_id,
          expected.version,
          at,
          expected.run_id
        ]
      );
      return updated.rows.length === 1;
    });
  }
  async effect(tenantId: string, runId: string, callId: string) {
    await this.ready();
    const row = (
      await this.engine.query(`${effects} WHERE r.tenant_id=? AND c.run_id=? AND c.id=?`, [
        tenantId,
        runId,
        callId
      ])
    ).rows[0];
    return row ? workflowEffectRecord(row) : null;
  }
  async resolution(
    tenantId: string,
    runId: string,
    identity: { key: string } | { callId: string; generation: number },
    evidenceOnly = false
  ) {
    await this.ready();
    const table = evidenceOnly ? workflowEffectAttestationsTable : workflowEffectResolutionsTable;
    const columns = Object.keys(table.columns)
      .map((name) => (name === 'result' ? 'CAST(result AS TEXT) AS result' : name))
      .join(',');
    const row = (
      await this.engine.query(
        `SELECT ${columns} FROM ${table.name} WHERE tenant_id=? AND run_id=? AND ${'key' in identity ? 'resolution_key=?' : 'call_id=? AND generation=?'}`,
        [
          tenantId,
          runId,
          ...('key' in identity ? [identity.key] : [identity.callId, identity.generation])
        ]
      )
    ).rows[0];
    return row ? workflowEffectResolution(row) : null;
  }
  async insertResolution(
    expected: WorkflowEffectRecord,
    r: WorkflowEffectResolution,
    evidenceOnly = false
  ) {
    await this.ready();
    return this.engine.transact(async (tx) => {
      const run = await this.holdRun(tx, expected.tenant_id, expected.run_id);
      const call = (
        await tx.query(
          `UPDATE agent_calls SET status=status WHERE id=? AND run_id=?
           RETURNING status,generation,attempt_count,CAST(input AS TEXT) AS input`,
          [expected.id, expected.run_id]
        )
      ).rows[0];
      const providerRef = (
        await tx.query(
          'SELECT target_id FROM agent_attempts WHERE call_id=? ORDER BY dispatched_at DESC,id DESC LIMIT 1',
          [expected.id]
        )
      ).rows[0]?.target_id;
      if (
        !run ||
        !call ||
        !(evidenceOnly
          ? ['running', 'failed', 'canceled'].includes(String(run.status))
          : run.status === 'running') ||
        Number(run.lease_generation) !== expected.generation ||
        call.status !== 'unknown' ||
        Number(call.generation) !== expected.generation ||
        Number(call.attempt_count) !== expected.attempt_count ||
        (providerRef ?? null) !== expected.provider_ref ||
        !isDeepStrictEqual(JSON.parse(String(call.input)), expected.input)
      )
        return false;
      if (
        evidenceOnly &&
        (
          await tx.query(
            'SELECT 1 FROM workflow_effect_resolutions WHERE call_id=? AND generation=?',
            [expected.id, expected.generation]
          )
        ).rows.length
      )
        return false;
      const inserted = await tx.query(
        `INSERT INTO ${evidenceOnly ? 'workflow_effect_attestations' : 'workflow_effect_resolutions'}(tenant_id,run_id,call_id,generation,resolution_key,intent_digest,outcome,request_digest,provider_ref,receipt_ref,receipt_digest,${evidenceOnly ? '' : 'result,'}reason,resolved_by,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,${evidenceOnly ? '' : '?,'}?,?,?) ON CONFLICT DO NOTHING RETURNING call_id`,
        [
          r.tenant_id,
          r.run_id,
          r.call_id,
          r.generation,
          r.resolution_key,
          r.intent_digest,
          r.outcome,
          r.request_digest,
          r.provider_ref,
          r.receipt_ref,
          r.receipt_digest,
          ...(evidenceOnly ? [] : [JSON.stringify(r.result)]),
          r.reason,
          r.resolved_by,
          r.created_at.toISOString()
        ]
      );
      return inserted.rows.length === 1;
    });
  }
  async pendingHumanWaits(tenantId: string, userId: string, executionIds: string[], now: Date) {
    if (!executionIds.length) return [];
    if (executionIds.length > 100) throw new Error('Workflow attention batch exceeds page size');
    await this.ready();
    const result = await this.engine.query(
      `SELECT ${waitColumns('w.')},e.id AS execution_id,r.status AS run_status,r.lease_generation,
       CAST(r.driver_state AS TEXT) AS driver_state FROM workflow_runtime_waits w
       JOIN workflow_executions e ON e.agent_run_id=w.run_id AND e.tenant_id=w.tenant_id
       JOIN agent_runs r ON r.id=w.run_id AND r.tenant_id=w.tenant_id
       WHERE e.tenant_id=? AND e.created_by=? AND e.id IN (${executionIds.map(() => '?').join(',')})
       AND e.status='running' AND e.cancel_requested_at IS NULL AND r.status='running'
       AND w.status='pending' AND w.node_kind IN ('Question','HumanApproval') AND w.deadline>?`,
      [tenantId, userId, ...executionIds, now.toISOString()]
    );
    return result.rows
      .filter((row) => {
        const generation = waitGeneration(row.configuration);
        return (
          (generation === null || generation === Number(row.lease_generation)) &&
          awaitsRequest(row, row.driver_state, String(row.request_key))
        );
      })
      .map((row) => workflowWaitRecord(row));
  }
  async observe(tenantId: string, runId: string, now: Date) {
    await this.ready();
    return this.engine.transact(async (tx) => {
      const run = await this.holdRun(tx, tenantId, runId);
      if (run) {
        const stale = (
          await tx.query(
            `SELECT id,CAST(configuration AS TEXT) AS configuration FROM workflow_runtime_waits
             WHERE tenant_id=? AND run_id=? AND status='pending'`,
            [tenantId, runId]
          )
        ).rows.filter((wait) => {
          const generation = waitGeneration(wait.configuration);
          return (
            run.status !== 'running' ||
            (generation !== null && generation !== Number(run.lease_generation))
          );
        });
        if (stale.length)
          await tx.query(
            `UPDATE workflow_runtime_waits SET status='cancelled',version=version+1,updated_at=?
             WHERE tenant_id=? AND run_id=? AND status='pending' AND id IN (${stale.map(() => '?').join(',')})`,
            [now.toISOString(), tenantId, runId, ...stale.map((wait) => wait.id!)]
          );
      }
      const waits = await tx.query(
        `SELECT ${waitColumns('')} FROM workflow_runtime_waits WHERE tenant_id=? AND run_id=? ORDER BY created_at,id`,
        [tenantId, runId]
      );
      const calls = await tx.query(
        `${effects} WHERE r.tenant_id=? AND c.run_id=? AND c.side_effect<>'none' ORDER BY c.created_at,c.id`,
        [tenantId, runId]
      );
      return {
        waits: waits.rows.map((row) => workflowWaitRecord(row)),
        effects: calls.rows.map((row) => workflowEffectRecord(row))
      };
    });
  }
}

const isoInstant = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',${column}/1000.0,'unixepoch')`;
const effectEvidenceTable = (name: string, result: boolean) => [
  {
    sql: `CREATE TABLE ${name}_instants(
      tenant_id TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES agent_runs(id),call_id TEXT NOT NULL REFERENCES agent_calls(id),
      generation INTEGER NOT NULL,resolution_key TEXT NOT NULL,intent_digest TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('confirmed_applied','confirmed_not_applied')),
      request_digest TEXT NOT NULL,provider_ref TEXT NOT NULL,receipt_ref TEXT NOT NULL,receipt_digest TEXT NOT NULL,
      ${result ? 'result TEXT,' : ''}reason TEXT NOT NULL,resolved_by TEXT NOT NULL,created_at TEXT NOT NULL,
      PRIMARY KEY(call_id,generation),UNIQUE(tenant_id,run_id,resolution_key))`
  },
  {
    sql: `INSERT INTO ${name}_instants SELECT tenant_id,run_id,call_id,generation,resolution_key,intent_digest,outcome,
      request_digest,provider_ref,receipt_ref,receipt_digest,${result ? 'result,' : ''}reason,resolved_by,${isoInstant('created_at')} FROM ${name}`
  },
  { sql: `DROP TABLE ${name}` },
  { sql: `ALTER TABLE ${name}_instants RENAME TO ${name}` }
];

async function migrateSqliteWorkflowInteractions(db: SqliteDatabase) {
  await db.coordinate('schema:workflow-interactions', async () => {
    const previous = Number(
      (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', ['graph-waits']))
        .rows[0]?.version ?? 0
    );
    if (previous <= 1) {
      await db.migrate('graph-waits', 1, [
        {
          sql: `CREATE TABLE native_graph_waits(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,request_key TEXT NOT NULL,
      node_id TEXT NOT NULL,node_kind TEXT NOT NULL,path_id TEXT NOT NULL,kind TEXT NOT NULL,
      not_before INTEGER NOT NULL,deadline INTEGER NOT NULL,configuration TEXT NOT NULL,input TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',payload TEXT,version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(run_id,request_key))`
        }
      ]);
    }
    if (previous <= 2)
      await db.migrate('graph-waits', 2, [
        { sql: 'ALTER TABLE native_graph_waits ADD COLUMN signal_key TEXT' },
        { sql: 'ALTER TABLE native_graph_waits ADD COLUMN signal_digest TEXT' },
        { sql: "ALTER TABLE native_graph_waits ADD COLUMN decisions TEXT NOT NULL DEFAULT '[]'" },
        { sql: 'ALTER TABLE native_graph_waits ADD COLUMN decided_by TEXT' },
        {
          sql: `CREATE TABLE workflow_effect_resolutions(
        tenant_id TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES agent_runs(id),call_id TEXT NOT NULL REFERENCES agent_calls(id),
        generation INTEGER NOT NULL,resolution_key TEXT NOT NULL,intent_digest TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('confirmed_applied','confirmed_not_applied')),
        request_digest TEXT NOT NULL,provider_ref TEXT NOT NULL,receipt_ref TEXT NOT NULL,receipt_digest TEXT NOT NULL,
        result TEXT,reason TEXT NOT NULL,resolved_by TEXT NOT NULL,created_at INTEGER NOT NULL,
        PRIMARY KEY(call_id,generation),UNIQUE(tenant_id,run_id,resolution_key))`
        },
        {
          sql: "CREATE INDEX native_graph_waits_pending ON native_graph_waits(tenant_id,run_id) WHERE status='pending'"
        }
      ]);
    // Keep the execution domain readable by v2 hosts. Preserve the original
    // checksum on databases already upgraded by the early v3 implementation.
    const receiptMigration = [
      {
        sql: `CREATE TABLE workflow_effect_attestations(
        tenant_id TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES agent_runs(id),call_id TEXT NOT NULL REFERENCES agent_calls(id),
        generation INTEGER NOT NULL,resolution_key TEXT NOT NULL,intent_digest TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('confirmed_applied','confirmed_not_applied')),
        request_digest TEXT NOT NULL,provider_ref TEXT NOT NULL,receipt_ref TEXT NOT NULL,receipt_digest TEXT NOT NULL,
        reason TEXT NOT NULL,resolved_by TEXT NOT NULL,created_at INTEGER NOT NULL,
        PRIMARY KEY(call_id,generation), UNIQUE(tenant_id,run_id,resolution_key))`
      }
    ];
    if (previous >= 3) await db.migrate('graph-waits', 3, receiptMigration);
    else await db.migrate('workflow-effect-attestations', 1, receiptMigration);
    // The Web host's table name and ISO instants, converted in place from epoch milliseconds.
    await db.migrate('workflow-runtime-waits', 1, [
      {
        sql: `CREATE TABLE workflow_runtime_waits(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,request_key TEXT NOT NULL,
      node_id TEXT NOT NULL,node_kind TEXT NOT NULL,path_id TEXT NOT NULL,kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',not_before TEXT NOT NULL,deadline TEXT NOT NULL,
      configuration TEXT NOT NULL,input TEXT NOT NULL,payload TEXT,signal_key TEXT,signal_digest TEXT,
      decisions TEXT NOT NULL DEFAULT '[]',decided_by TEXT,version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(run_id,request_key))`
      },
      {
        sql: `INSERT INTO workflow_runtime_waits(id,tenant_id,run_id,request_key,node_id,node_kind,path_id,kind,status,
      not_before,deadline,configuration,input,payload,signal_key,signal_digest,decisions,decided_by,version,created_at,updated_at)
      SELECT id,tenant_id,run_id,request_key,node_id,node_kind,path_id,kind,status,${isoInstant('not_before')},
      ${isoInstant('deadline')},configuration,input,payload,signal_key,signal_digest,decisions,decided_by,version,
      ${isoInstant('created_at')},${isoInstant('updated_at')} FROM native_graph_waits`
      },
      { sql: 'DROP TABLE native_graph_waits' },
      {
        sql: "CREATE INDEX workflow_runtime_waits_pending ON workflow_runtime_waits(tenant_id,run_id) WHERE status='pending'"
      },
      ...effectEvidenceTable('workflow_effect_resolutions', true),
      ...effectEvidenceTable('workflow_effect_attestations', false)
    ]);
  });
}

/** A SQLite host's store; the schema is brought up to date before its first statement. */
export function sqliteWorkflowInteractionStore(db: SqliteDatabase): SqlWorkflowInteractionStore {
  let migrated: Promise<void> | undefined;
  return new SqlWorkflowInteractionStore(
    sqliteEngine(db),
    () => (migrated ??= migrateSqliteWorkflowInteractions(db))
  );
}

export async function openSqliteWorkflowInteractionStore(db: SqliteDatabase) {
  const store = sqliteWorkflowInteractionStore(db);
  await store.initialize();
  return store;
}
