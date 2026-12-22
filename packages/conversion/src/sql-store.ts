import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { encodeExperienceJson, isValidExperience } from './experience.js';
import type {
  ConversionAuditEntry,
  ConversionAuditWriter,
  ConversionStore,
  ConversionTransactor,
  ConversionTx
} from './ports.js';
import {
  ACTIVE_JOB_STATUSES,
  ConversionError,
  type ConversionEvent,
  type ConversionJob,
  type EventKind,
  type ExperienceSnapshot,
  type JobStatus,
  type TargetKind
} from './types.js';

type Row = Record<string, EngineValue>;

const JOB_COLUMNS = `tenant_id, id, owner_user_id, target_kind, prompt, status,
  sandbox_id, service_name, task_id, run_id, agent_id, collaboration_id, grant_id,
  route, reason_code, policy_revision_id, policy_digest, agent_slot_binding_ref,
  authoring_plugin_key, external_task_id, external_queue_id, external_run_id, external_trace_id,
  result_text, product_id, product_name, product_revision,
  write_receipt_operation_id, write_receipt_idempotency_key, write_receipt_digest, write_receipt_occurred_at,
  last_error, idempotency_key, created_at, updated_at, experience_snapshot, lease_owner, lease_until`;

// Any unique constraint, the owner-scoped idempotency index included, leaves the row unwritten.
const INSERT_JOB_SQL = `
  INSERT INTO capability_conversion_jobs (${JOB_COLUMNS})
  VALUES (${Array.from({ length: 38 }, () => '?').join(', ')})
  ON CONFLICT DO NOTHING`;

const UPDATE_JOB_SQL = `
  UPDATE capability_conversion_jobs SET
    status = ?, sandbox_id = ?, service_name = ?, task_id = ?, run_id = ?, agent_id = ?,
    collaboration_id = ?, grant_id = ?, route = ?, reason_code = ?, policy_revision_id = ?,
    policy_digest = ?, agent_slot_binding_ref = ?, authoring_plugin_key = ?,
    external_task_id = ?, external_queue_id = ?, external_run_id = ?, external_trace_id = ?,
    result_text = ?, product_id = ?, product_name = ?,
    product_revision = ?, write_receipt_operation_id = ?, write_receipt_idempotency_key = ?,
    write_receipt_digest = ?, write_receipt_occurred_at = ?, last_error = ?, updated_at = ?,
    lease_owner = ?, lease_until = ?
  WHERE tenant_id = ? AND id = ?`;

const EVENT_COLUMNS =
  'seq, event_kind, run_id, task_id, agent_id, text, tool_name, file_path, terminal, occurred_at';

// Literal statuses, so the planner can use the partial index on active jobs.
const CLAIMABLE = `status IN (${ACTIVE_JOB_STATUSES.map((status) => `'${status}'`).join(', ')})
  AND (lease_owner = '' OR lease_until IS NULL OR lease_until <= ?)`;

/** The claim re-checks the lease on the row it writes, so two claimers never share a job. */
const CLAIM_ACTIVE_JOBS_SQL = `
  UPDATE capability_conversion_jobs
  SET lease_owner = ?, lease_until = ?
  WHERE (tenant_id, id) IN (
    SELECT tenant_id, id FROM capability_conversion_jobs
    WHERE ${CLAIMABLE}
    ORDER BY created_at ASC
    LIMIT ?
  ) AND ${CLAIMABLE}
  RETURNING ${JOB_COLUMNS}`;

const RELEASE_LEASE_SQL = `
  UPDATE capability_conversion_jobs
  SET lease_owner = '', lease_until = NULL
  WHERE tenant_id = ? AND id = ? AND lease_owner = ?`;

function idempotencyConflict(): ConversionError {
  return new ConversionError(
    'conflict',
    'conversion_idempotency_conflict',
    '转化幂等键已绑定其他请求。'
  );
}

const notFound = (): ConversionError =>
  new ConversionError('not_found', 'conversion_job_not_found', '转化任务不存在。');

function text(value: EngineValue | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function date(value: EngineValue | undefined): Date {
  return new Date(String(value));
}

function nullableDate(value: EngineValue | undefined): Date | null {
  return value === null || value === undefined ? null : date(value);
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function scanExperience(raw: EngineValue | undefined): ExperienceSnapshot | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ConversionError('internal', 'conversion_job_write', 'stored experience is corrupt');
  }
  const stored = parsed as Record<string, unknown>;
  const acceptance = (stored.acceptance ?? {}) as Record<string, unknown>;
  const goals = Array.isArray(stored.goals) ? stored.goals : [];
  const snapshot: ExperienceSnapshot = {
    version: Number(stored.version),
    id: String(stored.id ?? ''),
    digest: String(stored.digest ?? ''),
    tenantId: String(stored.tenantId ?? ''),
    ownerUserId: String(stored.ownerUserId ?? ''),
    matterId: String(stored.matterId ?? ''),
    rowVersion: Number(stored.rowVersion),
    factRevision: Number(stored.factRevision),
    title: String(stored.title ?? ''),
    description: String(stored.description ?? ''),
    memory: String(stored.memory ?? ''),
    memoryRevision: Number(stored.memoryRevision),
    goals: goals.map((goal) => {
      const entry = goal as Record<string, unknown>;
      return {
        goalId: String(entry.goalId ?? ''),
        runId: String(entry.runId ?? ''),
        checkpointVersion: Number(entry.checkpointVersion),
        goalRevision: Number(entry.goalRevision),
        goalDigest: String(entry.goalDigest ?? ''),
        bindingId: String(entry.bindingId ?? ''),
        bindingRevision: Number(entry.bindingRevision),
        bindingDigest: String(entry.bindingDigest ?? ''),
        criteria: Array.isArray(entry.criteria) ? entry.criteria.map(String) : []
      };
    }),
    acceptance: {
      eventId: String(acceptance.eventId ?? ''),
      sequence: Number(acceptance.sequence),
      actorId: String(acceptance.actorId ?? ''),
      occurredAt: new Date(String(acceptance.occurredAt ?? '')),
      summary: String(acceptance.summary ?? ''),
      evidenceRefs: Array.isArray(acceptance.evidenceRefs)
        ? acceptance.evidenceRefs.map(String)
        : []
    }
  };
  if (!isValidExperience(snapshot)) {
    throw new ConversionError('internal', 'conversion_job_write', 'stored experience is corrupt');
  }
  return snapshot;
}

function scanJob(row: Row, events: ConversionEvent[] = []): ConversionJob {
  const tenantId = text(row['tenant_id']);
  return {
    tenantId,
    id: text(row['id']),
    ownerUserId: text(row['owner_user_id']),
    targetKind: text(row['target_kind']) as TargetKind,
    prompt: text(row['prompt']),
    status: text(row['status']) as JobStatus,
    sandboxId: text(row['sandbox_id']),
    serviceName: text(row['service_name']),
    taskId: text(row['task_id']),
    runId: text(row['run_id']),
    agentId: text(row['agent_id']),
    collaborationId: text(row['collaboration_id']),
    grantId: text(row['grant_id']),
    route: text(row['route']) as ConversionJob['route'],
    reasonCode: text(row['reason_code']),
    policyRevisionId: text(row['policy_revision_id']),
    policyDigest: text(row['policy_digest']),
    agentSlotBindingRef: text(row['agent_slot_binding_ref']),
    authoringPluginKey: text(row['authoring_plugin_key']),
    externalExecution: {
      taskId: text(row['external_task_id']),
      queueId: text(row['external_queue_id']),
      runId: text(row['external_run_id']),
      traceId: text(row['external_trace_id'])
    },
    resultText: text(row['result_text']),
    productId: text(row['product_id']),
    productName: text(row['product_name']),
    productRevision: text(row['product_revision']),
    writeReceipt: {
      tenantId,
      operationId: text(row['write_receipt_operation_id']),
      idempotencyKey: text(row['write_receipt_idempotency_key']),
      definitionDigest: text(row['write_receipt_digest']),
      occurredAt: nullableDate(row['write_receipt_occurred_at'])
    },
    lastError: text(row['last_error']),
    idempotencyKey: text(row['idempotency_key']),
    createdAt: date(row['created_at']),
    updatedAt: date(row['updated_at']),
    experience: scanExperience(row['experience_snapshot']),
    events,
    leaseOwner: text(row['lease_owner']),
    leaseUntil: nullableDate(row['lease_until'])
  };
}

function scanEvent(row: Row): ConversionEvent {
  return {
    kind: text(row['event_kind']) as EventKind,
    seq: Number(row['seq']),
    occurredAt: date(row['occurred_at']),
    runId: text(row['run_id']),
    taskId: text(row['task_id']),
    agentId: text(row['agent_id']),
    text: text(row['text']),
    toolName: text(row['tool_name']),
    filePath: text(row['file_path']),
    terminal: row['terminal'] === 1
  };
}

/** The jsonb column stores the versioned camelCase representation (legacy
 * storedExperience tags); the seal is re-verified before any write. */
function marshalExperience(snapshot: ExperienceSnapshot | null): string | null {
  if (snapshot === null) return null;
  if (!isValidExperience(snapshot)) {
    throw new ConversionError('internal', 'conversion_job_write', 'invalid experience snapshot');
  }
  return encodeExperienceJson(snapshot, 'camel');
}

/** The mutable projection; prompt, target kind, idempotency key, creation time and experience never change. */
function mutableValues(job: ConversionJob): EngineValue[] {
  return [
    job.status,
    job.sandboxId,
    job.serviceName,
    job.taskId,
    job.runId,
    job.agentId,
    job.collaborationId,
    job.grantId,
    job.route,
    job.reasonCode,
    job.policyRevisionId,
    job.policyDigest,
    job.agentSlotBindingRef,
    job.authoringPluginKey,
    job.externalExecution.taskId,
    job.externalExecution.queueId,
    job.externalExecution.runId,
    job.externalExecution.traceId,
    job.resultText,
    job.productId,
    job.productName,
    job.productRevision,
    job.writeReceipt.operationId,
    job.writeReceipt.idempotencyKey,
    job.writeReceipt.definitionDigest,
    iso(job.writeReceipt.occurredAt)
  ];
}

function jobValues(job: ConversionJob): EngineValue[] {
  const [status, ...rest] = mutableValues(job);
  return [
    job.tenantId,
    job.id,
    job.ownerUserId,
    job.targetKind,
    job.prompt,
    status!,
    ...rest,
    job.lastError,
    job.idempotencyKey,
    job.createdAt.toISOString(),
    job.updatedAt.toISOString(),
    marshalExperience(job.experience),
    job.leaseOwner,
    iso(job.leaseUntil)
  ];
}

interface SqlConversionTx extends ConversionTx {
  readonly storage: StorageTransaction;
}

function storage(tx: ConversionTx): StorageTransaction {
  if (!('storage' in tx))
    throw new Error('foreign transaction handle passed to a conversion store');
  return (tx as SqlConversionTx).storage;
}

function executor(
  engine: StorageEngine,
  tx: ConversionTx | undefined
): Pick<StorageEngine, 'query'> {
  return tx === undefined ? engine : storage(tx);
}

export class SqlConversionStore implements ConversionStore {
  constructor(private readonly engine: StorageEngine) {}

  async insertJob(job: ConversionJob, tx?: ConversionTx): Promise<void> {
    const result = await executor(this.engine, tx).query(INSERT_JOB_SQL, jobValues(job));
    if (result.changes !== 1) throw idempotencyConflict();
  }

  async getJob(tenantId: string, id: string, tx?: ConversionTx): Promise<ConversionJob> {
    const { rows } = await executor(this.engine, tx).query(
      `SELECT ${JOB_COLUMNS} FROM capability_conversion_jobs WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    const row = rows[0];
    if (!row) throw notFound();
    return scanJob(row, await this.listEvents(tenantId, id, tx));
  }

  async getJobByIdempotencyKey(
    tenantId: string,
    ownerUserId: string,
    key: string,
    tx?: ConversionTx
  ): Promise<ConversionJob> {
    const trimmed = key.trim();
    if (trimmed === '') throw notFound();
    const { rows } = await executor(this.engine, tx).query(
      `SELECT ${JOB_COLUMNS} FROM capability_conversion_jobs
       WHERE tenant_id = ? AND owner_user_id = ? AND idempotency_key = ? AND idempotency_key <> ''`,
      [tenantId, ownerUserId, trimmed]
    );
    const row = rows[0];
    if (!row) throw notFound();
    return scanJob(row, await this.listEvents(tenantId, text(row['id']), tx));
  }

  async listJobs(
    tenantId: string,
    ownerUserId: string,
    limit: number,
    tx?: ConversionTx
  ): Promise<ConversionJob[]> {
    const db = executor(this.engine, tx);
    const { rows } = await db.query(
      `SELECT ${JOB_COLUMNS} FROM capability_conversion_jobs
       WHERE tenant_id = ? AND owner_user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
      [tenantId, ownerUserId, limit]
    );
    const jobs = rows.map((row) => scanJob(row, []));
    if (jobs.length === 0) return jobs;
    const events = await db.query(
      `SELECT job_id, ${EVENT_COLUMNS} FROM capability_conversion_events
       WHERE tenant_id = ? AND job_id IN (${jobs.map(() => '?').join(', ')})
       ORDER BY job_id, seq ASC`,
      [tenantId, ...jobs.map((job) => job.id)]
    );
    const byJob = new Map<string, ConversionEvent[]>();
    for (const job of jobs) byJob.set(job.id, []);
    for (const row of events.rows) byJob.get(text(row['job_id']))?.push(scanEvent(row));
    for (const job of jobs) job.events = byJob.get(job.id) ?? [];
    return jobs;
  }

  async updateJob(job: ConversionJob, tx?: ConversionTx): Promise<void> {
    await executor(this.engine, tx).query(UPDATE_JOB_SQL, [
      ...mutableValues(job),
      job.lastError,
      job.updatedAt.toISOString(),
      job.leaseOwner,
      iso(job.leaseUntil),
      job.tenantId,
      job.id
    ]);
  }

  async replaceEvents(
    tenantId: string,
    jobId: string,
    events: ConversionEvent[],
    tx?: ConversionTx
  ): Promise<void> {
    const statements = [
      {
        sql: 'DELETE FROM capability_conversion_events WHERE tenant_id = ? AND job_id = ?',
        params: [tenantId, jobId]
      },
      ...events.map((event) => ({
        sql: `INSERT INTO capability_conversion_events (tenant_id, job_id, ${EVENT_COLUMNS})
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          tenantId,
          jobId,
          event.seq,
          event.kind,
          event.runId,
          event.taskId,
          event.agentId,
          event.text,
          event.toolName,
          event.filePath,
          event.terminal ? 1 : 0,
          event.occurredAt.toISOString()
        ]
      }))
    ];
    await (tx === undefined ? this.engine : storage(tx)).transaction(statements);
  }

  /** Claimers queue on one key; the claim itself re-checks the lease on every row it takes. */
  claimActiveJobs(
    leaseOwner: string,
    now: Date,
    leaseUntil: Date,
    limit: number
  ): Promise<ConversionJob[]> {
    return this.engine.transact(async (tx) => {
      await tx.lock('conversion-jobs:claim');
      const { rows } = await tx.query(CLAIM_ACTIVE_JOBS_SQL, [
        leaseOwner,
        leaseUntil.toISOString(),
        now.toISOString(),
        limit,
        now.toISOString()
      ]);
      const jobs = rows.map((row) => scanJob(row, []));
      if (jobs.length === 0) return jobs;
      const byTenant = new Map<string, ConversionJob[]>();
      for (const job of jobs) {
        const list = byTenant.get(job.tenantId);
        if (list) list.push(job);
        else byTenant.set(job.tenantId, [job]);
      }
      for (const [tenantId, tenantJobs] of byTenant) {
        const events = await tx.query(
          `SELECT job_id, ${EVENT_COLUMNS} FROM capability_conversion_events
           WHERE tenant_id = ? AND job_id IN (${tenantJobs.map(() => '?').join(', ')})
           ORDER BY job_id, seq ASC`,
          [tenantId, ...tenantJobs.map((job) => job.id)]
        );
        const byJob = new Map<string, ConversionEvent[]>();
        for (const job of tenantJobs) byJob.set(job.id, []);
        for (const row of events.rows) byJob.get(text(row['job_id']))?.push(scanEvent(row));
        for (const job of tenantJobs) job.events = byJob.get(job.id) ?? [];
      }
      jobs.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return jobs;
    });
  }

  async releaseLease(
    tenantId: string,
    id: string,
    leaseOwner: string,
    tx?: ConversionTx
  ): Promise<void> {
    await executor(this.engine, tx).query(RELEASE_LEASE_SQL, [tenantId, id, leaseOwner]);
  }

  private async listEvents(
    tenantId: string,
    jobId: string,
    tx?: ConversionTx
  ): Promise<ConversionEvent[]> {
    const { rows } = await executor(this.engine, tx).query(
      `SELECT ${EVENT_COLUMNS} FROM capability_conversion_events
       WHERE tenant_id = ? AND job_id = ?
       ORDER BY seq ASC`,
      [tenantId, jobId]
    );
    return rows.map(scanEvent);
  }
}

export class SqlConversionTransactor implements ConversionTransactor {
  constructor(private readonly engine: StorageEngine) {}

  within<T>(work: (tx: ConversionTx) => Promise<T>): Promise<T> {
    return this.engine.transact((storage) =>
      work({ conversionTx: 'conversion-tx', storage } as SqlConversionTx)
    );
  }
}

/**
 * Persistent, transactional audit log: a record given a transaction commits
 * with the domain mutation, so a rolled-back mutation leaves no success audit.
 */
export class SqlConversionAuditWriter implements ConversionAuditWriter {
  constructor(private readonly engine: StorageEngine) {}

  async record(entry: ConversionAuditEntry, tx?: ConversionTx): Promise<void> {
    await executor(this.engine, tx).query(
      `INSERT INTO capability_conversion_audit_log
         (tenant_id, actor_user_id, action, resource_id, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        entry.tenantId,
        entry.actorUserId,
        entry.action,
        entry.resourceId,
        JSON.stringify(entry.payload),
        entry.at.toISOString()
      ]
    );
  }
}
