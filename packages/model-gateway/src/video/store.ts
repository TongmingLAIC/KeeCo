import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import type { CatalogSqlDatabase } from '../catalog/sqlite.js';
import type { ModelPrincipal } from '../resolver.js';
import { VideoJobError, type VideoJob, type VideoJobStore } from './types.js';

function decode(row: Record<string, unknown>): VideoJob {
  const job = (
    typeof row['record'] === 'string' ? JSON.parse(row['record']) : row['record']
  ) as VideoJob;
  return {
    ...job,
    version: Number(row['version']),
    leaseToken: row['lease_token'] == null ? null : String(row['lease_token']),
    leaseUntil: Number(row['lease_until']),
    cancelRequested: Boolean(row['cancel_requested']),
    nextPollAt: row['next_poll_at'] == null ? null : Number(row['next_poll_at'])
  };
}
const audit = (job: VideoJob) =>
  JSON.stringify({
    status: job.state,
    billing: job.billing,
    delivery: job.delivery,
    model: job.input.model,
    providerId: job.binding.provider.id
  });

export class PgVideoJobStore implements VideoJobStore {
  constructor(private readonly pool: Pool) {}
  async retained(fact: { artifactId: string; digest: string | null; blobKey: string | null }) {
    return Boolean(
      (
        await this.pool.query(
          "SELECT 1 FROM model_video_jobs j JOIN artifacts a ON a.tenant_id::text=j.tenant_id::text AND a.created_by::text=j.user_id::text AND a.idempotency_key='model-video:'||j.id::text||':'||(j.record->>'reservationId') WHERE a.id=$1 OR a.digest=$2 OR a.blob_key=$3 LIMIT 1",
          [fact.artifactId, fact.digest, fact.blobKey]
        )
      ).rowCount
    );
  }
  async create(job: VideoJob) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `video-queue:${job.principal.tenantId}:${job.principal.userId}`
      ]);
      await client.query(
        `WITH inserted AS (
      INSERT INTO model_video_jobs(id,tenant_id,user_id,model_identifier,idempotency_key,record,next_poll_at)
      SELECT $1,$2,$3,$4,$5,$6,$7 WHERE (SELECT count(*) FROM model_video_jobs WHERE tenant_id=$2 AND user_id=$3 AND next_poll_at IS NOT NULL)<20 ON CONFLICT(tenant_id,user_id,idempotency_key) DO NOTHING RETURNING id)
      INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at)
      SELECT $2,$3,'model.video.create','model_video',id,$8,now() FROM inserted`,
        [
          job.id,
          job.principal.tenantId,
          job.principal.userId,
          job.binding.model.id ?? job.input.model,
          job.idempotencyKey,
          JSON.stringify(job),
          job.nextPollAt,
          audit(job)
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const saved = await this.find(job.principal, job.idempotencyKey);
    if (!saved) throw new VideoJobError('video_queue_full', 429);
    return saved;
  }
  async get(id: string) {
    const row = (await this.pool.query('SELECT * FROM model_video_jobs WHERE id=$1', [id])).rows[0];
    return row ? decode(row) : null;
  }
  async find(p: ModelPrincipal, key: string) {
    const row = (
      await this.pool.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3',
        [p.tenantId, p.userId, key]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }
  async list(p: ModelPrincipal, model?: string) {
    return (
      await this.pool.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=$1 AND user_id=$2 AND ($3::text IS NULL OR model_identifier=$3) ORDER BY id DESC LIMIT 100',
        [p.tenantId, p.userId, model ?? null]
      )
    ).rows.map(decode);
  }
  async claim(now: number, leaseMs: number, id?: string) {
    const row = (
      await this.pool.query(
        `WITH due AS (SELECT id FROM model_video_jobs WHERE next_poll_at<=$1 AND lease_until<=$1 AND ($4::uuid IS NULL OR id=$4) ORDER BY next_poll_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE model_video_jobs j SET lease_token=$2,lease_until=$3 FROM due WHERE j.id=due.id RETURNING j.*`,
        [now, newEntityId(), now + leaseMs, id ?? null]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }
  async nextPollAt(_now: number, after?: number): Promise<number | null> {
    const row = (
      await this.pool.query(
        `SELECT MIN(GREATEST(next_poll_at, COALESCE(lease_until, next_poll_at))) AS next_poll_at
         FROM model_video_jobs
         WHERE next_poll_at IS NOT NULL
           AND ($1::bigint IS NULL OR GREATEST(next_poll_at, COALESCE(lease_until, next_poll_at)) > $1)`,
        [after ?? null]
      )
    ).rows[0];
    return row?.next_poll_at == null ? null : Number(row.next_poll_at);
  }
  async save(job: VideoJob, now: number) {
    const result = await this.pool.query(
      `WITH updated AS (UPDATE model_video_jobs SET record=$4,version=version+1,next_poll_at=$5,lease_token=$6,lease_until=$7
      WHERE id=$1 AND version=$2 AND lease_token=$3 AND lease_until>$8 RETURNING id)
      INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at)
      SELECT $9,$10,'model.video.transition','model_video',id,$11,now() FROM updated`,
      [
        job.id,
        job.version,
        job.leaseToken,
        JSON.stringify(job),
        job.nextPollAt,
        job.leaseToken,
        job.leaseUntil,
        now,
        job.principal.tenantId,
        job.principal.userId,
        audit(job)
      ]
    );
    if (result.rowCount) job.version++;
    return Boolean(result.rowCount);
  }
  async cancel(id: string, p: ModelPrincipal, now: number) {
    await this.pool.query(
      `WITH updated AS (UPDATE model_video_jobs SET cancel_requested=true,next_poll_at=$4 WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND NOT cancel_requested AND record->>'state' IN ('queued','admitting','submitting','running') RETURNING id)
      INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at)
      SELECT $2,$3,'model.video.cancel','model_video',id,'{}',now() FROM updated`,
      [id, p.tenantId, p.userId, now]
    );
  }
}

export class SqliteVideoJobStore implements VideoJobStore {
  private constructor(private readonly db: CatalogSqlDatabase) {}
  static async open(db: CatalogSqlDatabase) {
    await db.migrate('model-video-jobs', 1, [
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
      { sql: 'CREATE INDEX model_video_jobs_owner ON model_video_jobs(tenant_id,user_id,id DESC)' }
    ]);
    return new SqliteVideoJobStore(db);
  }
  async retained(fact: { artifactId: string; digest: string | null; blobKey: string | null }) {
    return Boolean(
      (
        await this.db.query(
          "SELECT 1 FROM model_video_jobs j JOIN artifacts a ON a.tenant_id=j.tenant_id AND json_extract(a.record,'$.createdBy')=j.user_id AND a.idempotency_key='model-video:'||j.id||':'||json_extract(j.record,'$.reservationId') WHERE a.id=? OR a.digest=? OR a.blob_key=? LIMIT 1",
          [fact.artifactId, fact.digest, fact.blobKey]
        )
      ).rows.length
    );
  }
  async create(job: VideoJob) {
    await this.db.transaction([
      {
        sql: `INSERT INTO model_video_jobs(id,tenant_id,user_id,model_identifier,idempotency_key,record,next_poll_at) SELECT ?,?,?,?,?,?,? WHERE (SELECT count(*) FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND next_poll_at IS NOT NULL)<20 ON CONFLICT(tenant_id,user_id,idempotency_key) DO NOTHING`,
        params: [
          job.id,
          job.principal.tenantId,
          job.principal.userId,
          job.binding.model.id ?? job.input.model,
          job.idempotencyKey,
          JSON.stringify(job),
          job.nextPollAt,
          job.principal.tenantId,
          job.principal.userId
        ]
      },
      {
        sql: `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) SELECT ?,?,'model.video.create','model_video',?,?,? WHERE changes()=1`,
        params: [job.principal.tenantId, job.principal.userId, job.id, audit(job), job.createdAt]
      }
    ]);
    const saved = await this.find(job.principal, job.idempotencyKey);
    if (!saved) throw new VideoJobError('video_queue_full', 429);
    return saved;
  }
  async get(id: string) {
    const row = (await this.db.query('SELECT * FROM model_video_jobs WHERE id=?', [id])).rows[0];
    return row ? decode(row) : null;
  }
  async find(p: ModelPrincipal, key: string) {
    const row = (
      await this.db.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND idempotency_key=?',
        [p.tenantId, p.userId, key]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }
  async list(p: ModelPrincipal, model?: string) {
    return (
      await this.db.query(
        'SELECT * FROM model_video_jobs WHERE tenant_id=? AND user_id=? AND (? IS NULL OR model_identifier=?) ORDER BY id DESC LIMIT 100',
        [p.tenantId, p.userId, model ?? null, model ?? null]
      )
    ).rows.map(decode);
  }
  async claim(now: number, leaseMs: number, id?: string) {
    const row = (
      await this.db.query(
        `UPDATE model_video_jobs SET lease_token=?,lease_until=? WHERE id=(SELECT id FROM model_video_jobs WHERE next_poll_at<=? AND lease_until<=? AND (? IS NULL OR id=?) ORDER BY next_poll_at,id LIMIT 1) RETURNING *`,
        [newEntityId(), now + leaseMs, now, now, id ?? null, id ?? null]
      )
    ).rows[0];
    return row ? decode(row) : null;
  }
  async nextPollAt(_now: number, after?: number): Promise<number | null> {
    const row = (
      await this.db.query(
        `SELECT MIN(MAX(next_poll_at, COALESCE(lease_until, next_poll_at))) AS next_poll_at
         FROM model_video_jobs
         WHERE next_poll_at IS NOT NULL
           AND (? IS NULL OR MAX(next_poll_at, COALESCE(lease_until, next_poll_at)) > ?)`,
        [after ?? null, after ?? null]
      )
    ).rows[0];
    return row?.next_poll_at == null ? null : Number(row.next_poll_at);
  }
  async save(job: VideoJob, now: number) {
    const result = await this.db.transaction([
      {
        sql: `UPDATE model_video_jobs SET record=?,version=version+1,next_poll_at=?,lease_token=?,lease_until=? WHERE id=? AND version=? AND lease_token=? AND lease_until>?`,
        params: [
          JSON.stringify(job),
          job.nextPollAt,
          job.leaseToken,
          job.leaseUntil,
          job.id,
          job.version,
          job.leaseToken,
          now
        ]
      },
      {
        sql: `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) SELECT ?,?,'model.video.transition','model_video',?,?,? WHERE changes()=1`,
        params: [job.principal.tenantId, job.principal.userId, job.id, audit(job), job.updatedAt]
      }
    ]);
    if (result[0]?.changes) job.version++;
    return Boolean(result[0]?.changes);
  }
  async cancel(id: string, p: ModelPrincipal, now: number) {
    await this.db.transaction([
      {
        sql: `UPDATE model_video_jobs SET cancel_requested=1,next_poll_at=? WHERE id=? AND tenant_id=? AND user_id=? AND cancel_requested=0 AND json_extract(record,'$.state') IN ('queued','admitting','submitting','running')`,
        params: [now, id, p.tenantId, p.userId]
      },
      {
        sql: `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) SELECT ?,?,'model.video.cancel','model_video',?,'{}',? WHERE changes()=1`,
        params: [p.tenantId, p.userId, id, new Date(now).toISOString()]
      }
    ]);
  }
}
