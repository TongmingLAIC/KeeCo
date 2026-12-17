import { newEntityId } from '@keeco/ids';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  StorageEngineError,
  type EngineStatement,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { ModelPrincipal } from '../resolver.js';
import { VideoJobError, type VideoJob, type VideoJobStore } from './types.js';

type ArtifactFact = Parameters<VideoJobStore['retained']>[0];
/**
 * The artifact rows that hold a fact's id, digest or blob key, read by the
 * host from its artifact store. The store alone decides whether one of them
 * belongs to a job.
 */
export type VideoArtifactOwners = (
  fact: ArtifactFact
) => Promise<readonly { tenantId: string; createdBy: string; idempotencyKey: string }[]>;

const JOB_ARTIFACT =
  /^model-(?:video|last-frame):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/;
const CANCELLABLE = ['queued', 'admitting', 'submitting', 'running'];
const DUE_AT = 'CASE WHEN lease_until>next_poll_at THEN lease_until ELSE next_poll_at END';
const AUDIT =
  "INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,?,'model_video',?,?,?)";

function decode(row: Record<string, EngineValue>): VideoJob {
  return {
    ...(JSON.parse(String(row['record'])) as VideoJob),
    version: Number(row['version']),
    leaseToken: row['lease_token'] === null ? null : String(row['lease_token']),
    leaseUntil: Number(row['lease_until']),
    cancelRequested: Number(row['cancel_requested']) === 1,
    nextPollAt: row['next_poll_at'] === null ? null : Number(row['next_poll_at'])
  };
}
const transition = (job: VideoJob) =>
  JSON.stringify({
    status: job.state,
    billing: job.billing,
    delivery: job.delivery,
    model: job.input.model,
    providerId: job.binding.provider.id
  });

/**
 * The video job store of every host; the host supplies the engine. A job
 * changes only under its version and live lease, and each change commits with
 * its audit row or not at all. `state` and `reservation_id` repeat the record
 * so that cancellation and retention compare columns.
 */
export class SqlVideoJobStore implements VideoJobStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly artifactOwners: VideoArtifactOwners
  ) {}
  /** Runs `change` and its audit row together; false when `change` matched no row. */
  private async audited(
    change: EngineStatement,
    principal: ModelPrincipal,
    action: string,
    id: string,
    payload: string,
    at: string,
    db: Pick<StorageEngine, 'transaction'> = this.engine
  ) {
    try {
      await db.transaction([
        { ...change, expectRows: 1 },
        { sql: AUDIT, params: [principal.tenantId, principal.userId, action, id, payload, at] }
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return false;
      throw error;
    }
  }
  async retained(fact: ArtifactFact) {
    for (const owner of await this.artifactOwners(fact)) {
      const [, id, reservationId] = JOB_ARTIFACT.exec(owner.idempotencyKey) ?? [];
      if (!id || !reservationId) continue;
      const { rows } = await this.engine.query(
        'SELECT 1 AS held FROM model_video_jobs WHERE id=? AND CAST(tenant_id AS TEXT)=? AND CAST(user_id AS TEXT)=? AND reservation_id=?',
        [id, owner.tenantId, owner.createdBy, reservationId]
      );
      if (rows.length > 0) return true;
    }
    return false;
  }
  async create(job: VideoJob) {
    const { tenantId, userId } = job.principal;
    await this.engine.transact(async (tx) => {
      await tx.lock(`video-queue:${tenantId}:${userId}`);
      return this.audited(
        {
          sql: `INSERT INTO model_video_jobs(id,tenant_id,user_id,model_identifier,idempotency_key,record,next_poll_at,state,reservation_id)
            SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND next_poll_at IS NOT NULL)<20
            ON CONFLICT(tenant_id,user_id,idempotency_key) DO NOTHING`,
          params: [
            job.id,
            tenantId,
            userId,
            job.binding.model.id ?? job.input.model,
            job.idempotencyKey,
            JSON.stringify(job),
            job.nextPollAt,
            job.state,
            job.reservationId,
            tenantId,
            userId
          ]
        },
        job.principal,
        'model.video.create',
        job.id,
        transition(job),
        job.createdAt,
        tx
      );
    });
    const saved = await this.find(job.principal, job.idempotencyKey);
    if (!saved) throw new VideoJobError('video_queue_full', 429);
    return saved;
  }
  async get(id: string) {
    const row = (await this.engine.query('SELECT * FROM model_video_jobs WHERE id=?', [id]))
      .rows[0];
    return row ? decode(row) : null;
  }
  async find(p: ModelPrincipal, key: string) {
    const row = (
      await this.engine.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND idempotency_key=?',
        [p.tenantId, p.userId, key]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }
  async list(p: ModelPrincipal, model?: string) {
    return (
      await this.engine.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND (CAST(? AS TEXT) IS NULL OR model_identifier=?) ORDER BY id DESC LIMIT 100',
        [p.tenantId, p.userId, model ?? null, model ?? null]
      )
    ).rows.map(decode);
  }
  /** The lease is taken only while the chosen job is still unleased, so two claimers never share one. */
  claim(now: number, leaseMs: number, id?: string) {
    return this.engine.transact(async (tx) => {
      await tx.lock('video-jobs:claim');
      const row = (
        await tx.query(
          `UPDATE model_video_jobs SET lease_token=?,lease_until=?
            WHERE id=(SELECT id FROM model_video_jobs WHERE next_poll_at<=? AND lease_until<=? AND (CAST(? AS TEXT) IS NULL OR id=?) ORDER BY next_poll_at,id LIMIT 1)
              AND next_poll_at<=? AND lease_until<=? RETURNING *`,
          [newEntityId(), now + leaseMs, now, now, id ?? null, id ?? null, now, now]
        )
      ).rows[0];
      return row ? decode(row) : null;
    });
  }
  async nextPollAt(_now: number, after?: number): Promise<number | null> {
    const row = (
      await this.engine.query(
        `SELECT MIN(${DUE_AT}) AS next_poll_at FROM model_video_jobs
          WHERE next_poll_at IS NOT NULL AND (CAST(? AS TEXT) IS NULL OR ${DUE_AT}>?)`,
        [after ?? null, after ?? null]
      )
    ).rows[0];
    return row?.['next_poll_at'] == null ? null : Number(row['next_poll_at']);
  }
  async save(job: VideoJob, now: number) {
    const saved = await this.audited(
      {
        sql: 'UPDATE model_video_jobs SET record=?,state=?,version=version+1,next_poll_at=?,lease_token=?,lease_until=? WHERE id=? AND version=? AND lease_token=? AND lease_until>?',
        params: [
          JSON.stringify(job),
          job.state,
          job.nextPollAt,
          job.leaseToken,
          job.leaseUntil,
          job.id,
          job.version,
          job.leaseToken,
          now
        ]
      },
      job.principal,
      'model.video.transition',
      job.id,
      transition(job),
      new Date(now).toISOString()
    );
    if (saved) job.version++;
    return saved;
  }
  async cancel(id: string, p: ModelPrincipal, now: number) {
    await this.audited(
      {
        sql: `UPDATE model_video_jobs SET cancel_requested=?,next_poll_at=? WHERE id=? AND tenant_id=? AND user_id=? AND cancel_requested=? AND state IN (${CANCELLABLE.map(() => '?').join(',')})`,
        params: [1, now, id, p.tenantId, p.userId, 0, ...CANCELLABLE]
      },
      p,
      'model.video.cancel',
      id,
      '{}',
      new Date(now).toISOString()
    );
  }
}

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteVideoJobStore(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>,
  artifactOwners: VideoArtifactOwners
): Promise<SqlVideoJobStore> {
  await applyDomainMigrations(db, 'model-video-jobs', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE model_video_jobs (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,model_identifier TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),version INTEGER NOT NULL DEFAULT 0,
      next_poll_at INTEGER,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,cancel_requested INTEGER NOT NULL DEFAULT 0,
      UNIQUE(tenant_id,user_id,idempotency_key))`
        },
        {
          sql: 'CREATE INDEX model_video_jobs_due ON model_video_jobs(next_poll_at,lease_until) WHERE next_poll_at IS NOT NULL'
        },
        {
          sql: 'CREATE INDEX model_video_jobs_owner ON model_video_jobs(tenant_id,user_id,id DESC)'
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          script: true,
          sql: `
        CREATE TABLE model_video_job_columns (
          id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,model_identifier TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),version INTEGER NOT NULL DEFAULT 0,
          next_poll_at INTEGER,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,cancel_requested INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL,reservation_id TEXT NOT NULL,
          UNIQUE(tenant_id,user_id,idempotency_key),
          CHECK(state=json_extract(record,'$.state') AND reservation_id=COALESCE(json_extract(record,'$.reservationId'),'')));
        INSERT INTO model_video_job_columns
          SELECT id,tenant_id,user_id,model_identifier,idempotency_key,record,version,next_poll_at,lease_token,
            lease_until,cancel_requested,json_extract(record,'$.state'),COALESCE(json_extract(record,'$.reservationId'),'')
          FROM model_video_jobs;
        DROP TABLE model_video_jobs;
        ALTER TABLE model_video_job_columns RENAME TO model_video_jobs;
        CREATE INDEX model_video_jobs_due ON model_video_jobs(next_poll_at,lease_until) WHERE next_poll_at IS NOT NULL;
        CREATE INDEX model_video_jobs_owner ON model_video_jobs(tenant_id,user_id,id DESC);
      `
        }
      ],
      rebuild: true
    }
  ]);
  return new SqlVideoJobStore(sqliteEngine(db), artifactOwners);
}

export const modelVideoJobsTable = defineTable({
  name: 'model_video_jobs',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    model_identifier: { type: 'text' },
    idempotency_key: { type: 'text' },
    record: { type: 'json' },
    version: { type: 'integer' },
    next_poll_at: { type: 'integer', nullable: true },
    lease_token: { type: 'text', nullable: true },
    lease_until: { type: 'integer' },
    cancel_requested: { type: 'boolean' },
    state: { type: 'text' },
    reservation_id: { type: 'text' }
  }
});
