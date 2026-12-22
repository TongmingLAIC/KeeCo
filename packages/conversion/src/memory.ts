import type {
  ConversionAuditEntry,
  ConversionAuditWriter,
  ConversionStore,
  ConversionTransactor,
  ConversionTx
} from './ports.js';
import {
  ConversionError,
  isTerminalJobStatus,
  type ConversionEvent,
  type ConversionJob
} from './types.js';

/**
 * In-memory Conversion persistence for tests and the no-database profile.
 * Semantics mirror the PostgreSQL store: tenant-scoped rows, the owner-scoped
 * idempotency unique index, and the recovery lease. Transactions are real
 * copy-on-write scopes: staged writes apply only at commit, so a failing
 * audit record rolls the job mutation back and no reader observes staged
 * state before commit.
 */

function cloneJob(job: ConversionJob): ConversionJob {
  return {
    ...job,
    experience: job.experience === null ? null : structuredClone(job.experience),
    externalExecution: { ...job.externalExecution },
    writeReceipt: { ...job.writeReceipt },
    events: job.events.map((event) => ({ ...event }))
  };
}

/**
 * Staged transaction mirroring BEGIN/COMMIT/ROLLBACK. Using it after
 * settlement is a programming error, not a domain failure.
 */
export class MemoryConversionTx implements ConversionTx {
  readonly conversionTx = 'conversion-tx';
  private readonly ops: (() => void)[] = [];
  private settled = false;

  stage(op: () => void): void {
    if (this.settled) throw new Error('memory conversion transaction already settled');
    this.ops.push(op);
  }

  commit(): void {
    if (this.settled) throw new Error('memory conversion transaction already settled');
    this.settled = true;
    for (const op of this.ops) op();
  }

  discard(): void {
    if (this.settled) throw new Error('memory conversion transaction already settled');
    this.settled = true;
    this.ops.length = 0;
  }
}

function requireMemoryTx(tx: ConversionTx): MemoryConversionTx {
  if (!(tx instanceof MemoryConversionTx)) {
    throw new Error('foreign transaction handle passed to the in-memory conversion store');
  }
  return tx;
}

const jobKey = (tenantId: string, id: string): string => JSON.stringify([tenantId, id]);

export class InMemoryConversionStore implements ConversionStore {
  private readonly jobs = new Map<string, ConversionJob>();
  private readonly events = new Map<string, ConversionEvent[]>();

  async insertJob(job: ConversionJob, tx?: ConversionTx): Promise<void> {
    if (this.jobs.has(jobKey(job.tenantId, job.id))) {
      throw new ConversionError(
        'conflict',
        'conversion_idempotency_conflict',
        '转化幂等键已绑定其他请求。'
      );
    }
    if (job.idempotencyKey !== '') {
      for (const existing of this.jobs.values()) {
        if (
          existing.tenantId === job.tenantId &&
          existing.ownerUserId === job.ownerUserId &&
          existing.idempotencyKey === job.idempotencyKey
        ) {
          throw new ConversionError(
            'conflict',
            'conversion_idempotency_conflict',
            '转化幂等键已绑定其他请求。'
          );
        }
      }
    }
    const apply = () => {
      this.jobs.set(jobKey(job.tenantId, job.id), cloneJob(job));
    };
    if (tx === undefined) apply();
    else requireMemoryTx(tx).stage(apply);
  }

  async getJob(tenantId: string, id: string): Promise<ConversionJob> {
    const job = this.jobs.get(jobKey(tenantId, id));
    if (!job) throw notFound();
    return this.withEvents(job);
  }

  async getJobByIdempotencyKey(
    tenantId: string,
    ownerUserId: string,
    key: string
  ): Promise<ConversionJob> {
    const trimmed = key.trim();
    if (trimmed === '') throw notFound();
    for (const job of this.jobs.values()) {
      if (
        job.tenantId === tenantId &&
        job.ownerUserId === ownerUserId &&
        job.idempotencyKey === trimmed
      ) {
        return this.withEvents(job);
      }
    }
    throw notFound();
  }

  async listJobs(tenantId: string, ownerUserId: string, limit: number): Promise<ConversionJob[]> {
    const jobs = [...this.jobs.values()]
      .filter((job) => job.tenantId === tenantId && job.ownerUserId === ownerUserId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
    return jobs.map((job) => this.withEvents(job));
  }

  async updateJob(job: ConversionJob, tx?: ConversionTx): Promise<void> {
    const apply = () => {
      this.jobs.set(jobKey(job.tenantId, job.id), cloneJob(job));
    };
    if (tx === undefined) apply();
    else requireMemoryTx(tx).stage(apply);
  }

  async replaceEvents(
    tenantId: string,
    jobId: string,
    events: ConversionEvent[],
    tx?: ConversionTx
  ): Promise<void> {
    const apply = () => {
      this.events.set(
        jobKey(tenantId, jobId),
        events.map((event) => ({ ...event }))
      );
    };
    if (tx === undefined) apply();
    else requireMemoryTx(tx).stage(apply);
  }

  async claimActiveJobs(
    leaseOwner: string,
    now: Date,
    leaseUntil: Date,
    limit: number
  ): Promise<ConversionJob[]> {
    const candidates = [...this.jobs.values()]
      .filter(
        (job) =>
          !isTerminalJobStatus(job.status) &&
          (job.leaseOwner === '' ||
            job.leaseUntil === null ||
            job.leaseUntil.getTime() <= now.getTime())
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
    for (const job of candidates) {
      job.leaseOwner = leaseOwner;
      job.leaseUntil = leaseUntil;
    }
    return candidates.map((job) => this.withEvents(job));
  }

  async releaseLease(
    tenantId: string,
    id: string,
    leaseOwner: string,
    tx?: ConversionTx
  ): Promise<void> {
    const apply = () => {
      const job = this.jobs.get(jobKey(tenantId, id));
      if (!job || job.leaseOwner !== leaseOwner) return;
      job.leaseOwner = '';
      job.leaseUntil = null;
    };
    if (tx === undefined) apply();
    else requireMemoryTx(tx).stage(apply);
  }

  private withEvents(job: ConversionJob): ConversionJob {
    const events = this.events.get(jobKey(job.tenantId, job.id)) ?? [];
    const copy = cloneJob(job);
    copy.events = events.map((event) => ({ ...event }));
    return copy;
  }
}

const notFound = (): ConversionError =>
  new ConversionError('not_found', 'conversion_job_not_found', '转化任务不存在。');

/**
 * In-memory transaction: work runs serialized, staged writes apply only when
 * the work resolves, and a rejection discards them — the same commit/rollback
 * boundary as PostgreSQL.
 */
export class MemoryConversionTransactor implements ConversionTransactor {
  private tail: Promise<unknown> = Promise.resolve();

  within<T>(work: (tx: ConversionTx) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const scope = new MemoryConversionTx();
      try {
        const result = await work(scope);
        scope.commit();
        return result;
      } catch (error) {
        scope.discard();
        throw error;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

/** In-memory audit sink; staged on a transaction, applied at commit. */
export class InMemoryConversionAuditLog implements ConversionAuditWriter {
  readonly entries: ConversionAuditEntry[] = [];

  async record(entry: ConversionAuditEntry, tx?: ConversionTx): Promise<void> {
    const copy: ConversionAuditEntry = { ...entry, payload: { ...entry.payload } };
    if (tx === undefined) {
      this.entries.push(copy);
      return;
    }
    requireMemoryTx(tx).stage(() => {
      this.entries.push(copy);
    });
  }
}
