import {
  StorageEngineError,
  defineTable,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  assertCreatorCreationReplay,
  assertCreatorCreationUnchanged,
  validateCreatorCreationJob
} from './creation-evidence.js';
import {
  CreatorError,
  type CreatorActor,
  type CreatorJob,
  type CreatorStore,
  type CreatorCheckpoint,
  type CreatorStep
} from './types.js';

export function mergeCreatorCheckpoint(
  job: CreatorJob,
  current: CreatorJob,
  step?: CreatorStep | null,
  resume?: Parameters<CreatorCheckpoint>[1]
): void {
  assertCreatorCreationUnchanged(job, current);
  const decisions = new Map((current.publicationDecisions ?? []).map((entry) => [entry.id, entry]));
  for (const confirmation of [current.confirmation, job.confirmation]) {
    if (confirmation?.decision && !decisions.has(confirmation.id))
      decisions.set(confirmation.id, structuredClone(confirmation));
  }
  if (decisions.size) job.publicationDecisions = [...decisions.values()];
  if (resume) {
    if (current.version !== resume.expectedVersion)
      throw new CreatorError('creator_version_conflict');
    if (
      current.state !== 'cancelled' ||
      !current.cancellation ||
      current.activeStep ||
      step ||
      job.generation !== current.generation + 1
    )
      throw new CreatorError('creator_not_resumable');
    job.resumptions = [
      ...(current.resumptions ?? []),
      {
        cancellation: structuredClone(current.cancellation),
        at: job.updatedAt,
        actorUserId: job.userId,
        source: structuredClone(resume.source)
      }
    ];
    delete job.cancellation;
    delete job.confirmation;
    delete job.activeStep;
    job.version = current.version + 1;
    return;
  }
  if (step && current.cancellation) throw new CreatorError('creator_cancelled');
  if (current.cancellation) job.cancellation = structuredClone(current.cancellation);
  if (step) job.activeStep = structuredClone(step);
  else if (step === null) delete job.activeStep;
  job.version = Math.max(job.version, current.version + 1);
  if (job.cancellation) {
    job.state = job.activeStep ? 'cancelling' : 'cancelled';
    if (!job.confirmation?.decision) delete job.confirmation;
  }
}

const owns = (actor: CreatorActor, job: CreatorJob) =>
  actor.tenantId === job.tenantId &&
  actor.userId === job.userId &&
  actor.sessionId === job.sessionId;

export class MemoryCreatorStore implements CreatorStore {
  private readonly jobs = new Map<string, CreatorJob>();
  private readonly locks = new Map<string, Promise<void>>();

  async tryLocked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T | undefined> {
    if (this.locks.has(id)) return undefined;
    return this.locked(actor, id, work);
  }

  async create(job: CreatorJob): Promise<CreatorJob> {
    validateCreatorCreationJob(job);
    const previous = [...this.jobs.values()].find(
      (entry) => owns(job, entry) && entry.requestKey === job.requestKey
    );
    if (previous) {
      assertCreatorCreationReplay(job, previous);
      return structuredClone(previous);
    }
    if (this.jobs.has(job.id)) throw new CreatorError('creator_id_conflict');
    this.jobs.set(job.id, structuredClone(job));
    return structuredClone(job);
  }

  async get(actor: CreatorActor, id: string): Promise<CreatorJob | null> {
    const job = this.jobs.get(id);
    return job && owns(actor, job)
      ? structuredClone(validateCreatorCreationJob(job, actor, id))
      : null;
  }

  async list(actor: CreatorActor): Promise<CreatorJob[]> {
    return [...this.jobs.values()]
      .filter((job) => owns(actor, job))
      .map((job) => structuredClone(validateCreatorCreationJob(job, actor)));
  }

  async requestCancellation(
    actor: CreatorActor,
    id: string,
    request: NonNullable<CreatorJob['cancellation']>
  ): Promise<CreatorJob> {
    const job = this.jobs.get(id);
    if (!job || !owns(actor, job)) throw new CreatorError('creator_not_found');
    validateCreatorCreationJob(job, actor, id);
    if (job.state !== 'published' && !job.cancellation) {
      job.cancellation = structuredClone(request);
      job.state = job.activeStep ? 'cancelling' : 'cancelled';
      if (!job.confirmation?.decision) delete job.confirmation;
      job.version++;
      job.updatedAt = request.requestedAt;
    }
    return structuredClone(job);
  }

  async locked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(id, current);
    await previous;
    try {
      const job = await this.get(actor, id);
      if (!job) throw new CreatorError('creator_not_found');
      return await work(job, async (step, resume) => {
        mergeCreatorCheckpoint(job, this.jobs.get(id)!, step, resume);
        this.jobs.set(id, structuredClone(job));
      });
    } finally {
      release();
      if (this.locks.get(id) === current) this.locks.delete(id);
    }
  }
}

export const sessionCreationsTable = defineTable({
  name: 'session_creations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    session_id: { type: 'text' },
    request_key: { type: 'text' },
    body: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'session_id', 'request_key']]
});

const OWNED = 'id=? AND tenant_id=? AND owner_user_id=? AND session_id=?';
const owner = (actor: CreatorActor, id: string) => [
  id,
  actor.tenantId,
  actor.userId,
  actor.sessionId
];
const expectationFailed = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/**
 * The worker of a job holds `creator:<tenant>:<user>:<session>:<id>` across
 * its external IO, the key earlier releases took with a session advisory lock.
 * Checkpoints commit one by one, never spanning IO. Every write to a job's
 * body takes `creator-state:<id>` and holds the row it read, so a cancellation
 * is never lost to a checkpoint and never waits for the worker.
 */
export class SqlCreatorStore implements CreatorStore {
  constructor(private readonly engine: StorageEngine) {}

  async tryLocked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T | undefined> {
    const attempt = await this.engine.tryCoordinate(workerKey(actor, id), () =>
      this.run(actor, id, work)
    );
    return attempt.held ? attempt.value : undefined;
  }

  locked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T> {
    return this.engine.coordinate(workerKey(actor, id), () => this.run(actor, id, work));
  }

  async create(job: CreatorJob): Promise<CreatorJob> {
    validateCreatorCreationJob(job);
    const scope = [job.tenantId, job.userId, job.sessionId, job.requestKey];
    const [, saved] = await this.engine.transaction([
      {
        sql: `INSERT INTO session_creations (id,tenant_id,owner_user_id,session_id,request_key,body,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?)
              ON CONFLICT (tenant_id,owner_user_id,session_id,request_key) DO NOTHING`,
        params: [job.id, ...scope, JSON.stringify(job), job.createdAt, job.updatedAt]
      },
      {
        sql: 'SELECT body FROM session_creations WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND request_key=?',
        params: scope
      }
    ]);
    const body = JSON.parse(String(saved!.rows[0]!['body'])) as CreatorJob;
    assertCreatorCreationReplay(job, body);
    return body;
  }

  async get(actor: CreatorActor, id: string): Promise<CreatorJob | null> {
    const row = (
      await this.engine.query(`SELECT body FROM session_creations WHERE ${OWNED}`, owner(actor, id))
    ).rows[0];
    return row ? validateCreatorCreationJob(JSON.parse(String(row['body'])), actor, id) : null;
  }

  async list(actor: CreatorActor): Promise<CreatorJob[]> {
    const { rows } = await this.engine.query(
      'SELECT id,body FROM session_creations WHERE tenant_id=? AND owner_user_id=? AND session_id=? ORDER BY created_at,id',
      [actor.tenantId, actor.userId, actor.sessionId]
    );
    return rows.map((row) =>
      validateCreatorCreationJob(JSON.parse(String(row['body'])), actor, String(row['id']))
    );
  }

  requestCancellation(
    actor: CreatorActor,
    id: string,
    request: NonNullable<CreatorJob['cancellation']>
  ): Promise<CreatorJob> {
    return this.engine.transact(async (tx) => {
      const job = await held(tx, actor, id);
      if (job.state === 'published' || job.cancellation) return job;
      job.cancellation = structuredClone(request);
      job.state = job.activeStep ? 'cancelling' : 'cancelled';
      if (!job.confirmation?.decision) delete job.confirmation;
      job.version++;
      job.updatedAt = request.requestedAt;
      await write(tx, id, job);
      return job;
    });
  }

  private async run<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T> {
    const job = await this.get(actor, id);
    if (!job) throw new CreatorError('creator_not_found');
    return work(job, (step, resume) =>
      this.engine.transact(async (tx) => {
        mergeCreatorCheckpoint(job, await held(tx, actor, id), step, resume);
        await write(tx, id, job);
      })
    );
  }
}

const workerKey = (actor: CreatorActor, id: string) =>
  `creator:${actor.tenantId}:${actor.userId}:${actor.sessionId}:${id}`;

/**
 * The job as committed, held until the transaction ends. The row hold also
 * excludes writers of earlier releases, which locked the row instead of the key.
 */
async function held(tx: StorageTransaction, actor: CreatorActor, id: string): Promise<CreatorJob> {
  await tx.lock(`creator-state:${id}`);
  try {
    const [result] = await tx.guard([
      {
        sql: `SELECT body FROM session_creations WHERE ${OWNED}`,
        params: owner(actor, id),
        expectRows: 1
      }
    ]);
    return validateCreatorCreationJob(JSON.parse(String(result!.rows[0]!['body'])), actor, id);
  } catch (error) {
    if (expectationFailed(error)) throw new CreatorError('creator_not_found');
    throw error;
  }
}

async function write(tx: StorageTransaction, id: string, job: CreatorJob): Promise<void> {
  await tx.query('UPDATE session_creations SET body=?,updated_at=? WHERE id=?', [
    JSON.stringify(job),
    new Date().toISOString(),
    id
  ]);
}
