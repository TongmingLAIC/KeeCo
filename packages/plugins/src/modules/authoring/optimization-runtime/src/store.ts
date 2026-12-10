import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import {
  OptimizationError,
  optimizationDigest,
  type OptimizationActor,
  type OptimizationJob,
  type OptimizationStore
} from './types.js';
const scope = (actor: OptimizationActor) => [actor.tenantId, actor.userId, actor.sessionId];
const owned = (actor: OptimizationActor, job: OptimizationJob) =>
  scope(actor).every((v, i) => v === scope(job)[i]);
export const optimizationHoldoutDigest = (job: OptimizationJob) =>
  optimizationDigest(
    job.suite!.holdout.map(({ prompt, checks }) => optimizationDigest({ prompt, checks })).sort()
  );

export class MemoryOptimizationStore implements OptimizationStore {
  async recoverInterrupted(actor: OptimizationActor, id: string) {
    if (this.locks.has(id)) return;
    const job = this.jobs.get(id);
    if (job && owned(actor, job) && job.state === 'running') {
      job.state = job.cancelRequested ? 'cancelled' : 'failed';
      job.failure = 'optimization_interrupted_no_replay';
      if (job.activeStep?.kind === 'model' && !job.activeStep.outcomeUnknown) {
        job.usage.unknownCalls++;
        job.activeStep.outcomeUnknown = true;
      }
      job.version++;
    }
  }
  private readonly usedSuites = new Map<string, string>();
  async claimHoldout(job: OptimizationJob) {
    const key = `${job.tenantId}:${job.userId}:${optimizationHoldoutDigest(job)}`;
    if (this.usedSuites.has(key)) throw new OptimizationError('optimization_holdout_already_used');
    this.usedSuites.set(key, job.id);
  }
  readonly jobs = new Map<string, OptimizationJob>();
  private locks = new Map<string, Promise<unknown>>();
  async create(job: OptimizationJob) {
    const old = [...this.jobs.values()].find(
      (j) => owned(job, j) && j.origin.inputId === job.origin.inputId
    );
    if (old) return structuredClone(old);
    this.jobs.set(job.id, structuredClone(job));
    return structuredClone(job);
  }
  async get(actor: OptimizationActor, id: string) {
    const job = this.jobs.get(id);
    return job && owned(actor, job) ? structuredClone(job) : null;
  }
  async list(actor: OptimizationActor) {
    return structuredClone([...this.jobs.values()].filter((j) => owned(actor, j)));
  }
  async cancel(actor: OptimizationActor, id: string) {
    const job = this.jobs.get(id);
    if (!job || !owned(actor, job)) throw new OptimizationError('optimization_not_found');
    job.cancelRequested = true;
  }
  async locked<T>(
    actor: OptimizationActor,
    id: string,
    work: (job: OptimizationJob, save: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    const pending = (this.locks.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const job = await this.get(actor, id);
        if (!job) throw new OptimizationError('optimization_not_found');
        return work(job, async () => {
          job.cancelRequested ||= this.jobs.get(id)!.cancelRequested;
          job.version++;
          this.jobs.set(id, structuredClone(job));
        });
      });
    this.locks.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.locks.get(id) === pending) this.locks.delete(id);
    }
  }
}
export const sessionOptimizationsTable = defineTable({
  name: 'session_optimizations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    session_id: { type: 'text' },
    input_id: { type: 'text' },
    body: { type: 'json' },
    cancel_requested: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'session_id', 'input_id']]
});

export const optimizationHoldoutUsesTable = defineTable({
  name: 'optimization_holdout_uses',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    suite_digest: { type: 'text' },
    job_id: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'suite_digest']]
});

const OWNED = 'tenant_id=? AND owner_user_id=? AND session_id=? AND id=?';
const decode = (row: Record<string, unknown>): OptimizationJob => ({
  ...(JSON.parse(String(row['body'])) as OptimizationJob),
  cancelRequested: row['cancel_requested'] === 1
});

/**
 * The worker of a job holds `optimization:<tenant>:<user>:<session>:<id>`
 * across its external IO, the key earlier releases took with a session
 * advisory lock, and only that holder writes the body. A cancellation writes
 * `cancel_requested` alone, so it never waits for the worker.
 */
export class SqlOptimizationStore implements OptimizationStore {
  constructor(private readonly engine: StorageEngine) {}

  async recoverInterrupted(actor: OptimizationActor, id: string) {
    await this.engine.tryCoordinate(workerKey(actor, id), async () => {
      const job = await this.get(actor, id);
      if (job?.state !== 'running') return;
      job.state = job.cancelRequested ? 'cancelled' : 'failed';
      job.failure = 'optimization_interrupted_no_replay';
      job.version++;
      if (job.activeStep?.kind === 'model' && !job.activeStep.outcomeUnknown) {
        job.usage.unknownCalls++;
        job.activeStep.outcomeUnknown = true;
      }
      await this.engine.query(
        `UPDATE session_optimizations SET body=?,updated_at=? WHERE ${OWNED}`,
        [JSON.stringify(job), new Date().toISOString(), ...scope(actor), id]
      );
    });
  }

  async claimHoldout(job: OptimizationJob) {
    const { changes } = await this.engine.query(
      `INSERT INTO optimization_holdout_uses (tenant_id,owner_user_id,suite_digest,job_id,created_at)
       VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`,
      [job.tenantId, job.userId, optimizationHoldoutDigest(job), job.id, new Date().toISOString()]
    );
    if (changes !== 1) throw new OptimizationError('optimization_holdout_already_used');
  }

  async create(job: OptimizationJob) {
    const now = new Date().toISOString();
    const [, saved] = await this.engine.transaction([
      {
        sql: `INSERT INTO session_optimizations (id,tenant_id,owner_user_id,session_id,input_id,body,cancel_requested,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?)
              ON CONFLICT (tenant_id,owner_user_id,session_id,input_id) DO NOTHING`,
        params: [
          job.id,
          ...scope(job),
          job.origin.inputId,
          JSON.stringify(job),
          job.cancelRequested ? 1 : 0,
          job.createdAt,
          now
        ]
      },
      {
        sql: 'SELECT body,cancel_requested FROM session_optimizations WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND input_id=?',
        params: [...scope(job), job.origin.inputId]
      }
    ]);
    return decode(saved!.rows[0]!);
  }

  async get(actor: OptimizationActor, id: string) {
    const row = (
      await this.engine.query(
        `SELECT body,cancel_requested FROM session_optimizations WHERE ${OWNED}`,
        [...scope(actor), id]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }

  async list(actor: OptimizationActor) {
    const { rows } = await this.engine.query(
      'SELECT body,cancel_requested FROM session_optimizations WHERE tenant_id=? AND owner_user_id=? AND session_id=? ORDER BY created_at,id',
      scope(actor)
    );
    return rows.map(decode);
  }

  async cancel(actor: OptimizationActor, id: string) {
    const { changes } = await this.engine.query(
      `UPDATE session_optimizations SET cancel_requested=? WHERE ${OWNED}`,
      [1, ...scope(actor), id]
    );
    if (!changes) throw new OptimizationError('optimization_not_found');
  }

  locked<T>(
    actor: OptimizationActor,
    id: string,
    work: (job: OptimizationJob, save: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    return this.engine.coordinate(workerKey(actor, id), async () => {
      const job = await this.get(actor, id);
      if (!job) throw new OptimizationError('optimization_not_found');
      return work(job, async () => {
        job.version++;
        const row = (
          await this.engine.query(
            `UPDATE session_optimizations SET body=?,updated_at=? WHERE ${OWNED} RETURNING cancel_requested`,
            [JSON.stringify(job), new Date().toISOString(), ...scope(actor), id]
          )
        ).rows[0];
        if (!row) throw new OptimizationError('optimization_not_found');
        job.cancelRequested ||= row['cancel_requested'] === 1;
      });
    });
  }
}

const workerKey = (actor: OptimizationActor, id: string) =>
  `optimization:${scope(actor).join(':')}:${id}`;
