import { pgExecutor, pgTransaction } from '@keeco/storage';
import type { ArtifactHandoffMetadata } from './handoff.js';
import { createPgArtifactHandoff } from './handoff-pg.js';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { ArtifactRecord } from './types.js';
import type { ArtifactMetaStore } from './store.js';

interface ArtifactRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  name: string;
  media_type: string;
  size_bytes: string;
  digest: string | null;
  status: ArtifactRecord['status'];
  failure_reason: string | null;
  recovery_policy: ArtifactRecord['recoveryPolicy'] | null;
  personal_source: ArtifactRecord['personalSource'] | null;
  blob_key: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

const toRecord = (row: ArtifactRow): ArtifactRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  name: row.name,
  mediaType: row.media_type,
  sizeBytes: Number(row.size_bytes),
  digest: row.digest,
  status: row.status,
  failureReason: row.failure_reason,
  ...(row.recovery_policy ? { recoveryPolicy: row.recovery_policy } : {}),
  ...(row.personal_source ? { personalSource: row.personal_source } : {}),
  blobKey: row.blob_key,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at
});

export class PgArtifactMetaStore implements ArtifactMetaStore {
  private get queryOwner(): Pool | PoolClient {
    return this.scoped ? this.pool : pgExecutor(this.pool as Pool);
  }
  readonly authorityHandoff = createPgArtifactHandoff({
    query: () => this.queryOwner,
    transaction: (work) =>
      this.scoped ? work(this.pool as PoolClient) : pgTransaction(this.pool as Pool, work),
    bindAccess: (check) => {
      if (this.connectionState.access) throw new Error('artifact_authority_already_bound');
      this.connectionState.access = check;
    }
  });
  async storageUsage(owner?: { tenantId: string; createdBy?: string }) {
    const result = await this.queryOwner.query<{ bytes: string; uploads: string }>(
      `SELECT
      COALESCE(sum(size_bytes) FILTER (WHERE status='available' OR (status IN ('failed','deleted') AND blob_key IS NOT NULL)),0)::text AS bytes,
      count(*) FILTER (WHERE status IN ('uploading','verifying'))::text AS uploads
      FROM artifacts WHERE ($1::text IS NULL OR tenant_id=$1) AND ($2::text IS NULL OR created_by=$2)`,
      [owner?.tenantId ?? null, owner?.createdBy ?? null]
    );
    return { bytes: Number(result.rows[0]!.bytes), uploads: Number(result.rows[0]!.uploads) };
  }
  constructor(
    private readonly pool: Pool | PoolClient,
    private readonly scoped = false,
    private readonly connectionState: {
      broken: boolean;
      access?: Parameters<ArtifactHandoffMetadata['bindAccess']>[0] | undefined;
    } = { broken: false }
  ) {}
  async findLiveBlob(digest: string): Promise<string | null> {
    const result = await this.queryOwner.query<{ blob_key: string }>(
      "SELECT blob_key FROM artifacts WHERE digest=$1 AND status='available' AND blob_key IS NOT NULL ORDER BY id LIMIT 1",
      [digest]
    );
    return result.rows[0]?.blob_key ?? null;
  }

  async coordinate<T>(
    key: string,
    work: (store: ArtifactMetaStore) => Promise<T>,
    namespace: 'artifact' | 'deployment' = 'artifact'
  ): Promise<T> {
    // API/worker instances sharing an artifact authority coordinate together.
    // Independent schemas own different receipts and must not block each other.
    const lockName = "current_schema() || ':' || $2 || ':' || $1";
    const client = this.scoped ? (this.pool as PoolClient) : await (this.pool as Pool).connect();
    let locked = false;
    const state = this.scoped
      ? this.connectionState
      : { broken: false, access: this.connectionState.access };
    try {
      await client.query(`SELECT pg_advisory_lock(hashtextextended(${lockName}, 0))`, [
        key,
        namespace
      ]);
      locked = true;
      return await work(new PgArtifactMetaStore(client, true, state));
    } finally {
      if (locked)
        await client
          .query(`SELECT pg_advisory_unlock(hashtextextended(${lockName}, 0))`, [key, namespace])
          .catch(() => {
            state.broken = true;
          });
      if (!this.scoped) client.release(state.broken);
    }
  }

  async listInterrupted(before: Date, limit: number): Promise<ArtifactRecord[]> {
    const result = await this.queryOwner.query<ArtifactRow>(
      "SELECT * FROM artifacts WHERE status IN ('uploading','verifying') AND updated_at < $1 ORDER BY updated_at, id LIMIT $2",
      [before, limit]
    );
    return result.rows.map(toRecord);
  }

  async insert(
    record: ArtifactRecord,
    idempotencyKey: string | null
  ): Promise<ArtifactRecord | null> {
    const result = await this.queryOwner.query<ArtifactRow>(
      // S16: `updated_at` is the artifact sync watermark, so it is stamped by
      // the database clock (transaction start), never by the caller's Date —
      // the lagging window's bound is only provable when the stamp and the
      // read horizon share one clock.
      `INSERT INTO artifacts (id, tenant_id, name, media_type, size_bytes, digest, status,
         failure_reason, blob_key, idempotency_key, created_by, created_at, updated_at, deleted_at, recovery_policy, personal_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now(),$13,$14,$15)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        record.id,
        record.tenantId,
        record.name,
        record.mediaType,
        record.sizeBytes,
        record.digest,
        record.status,
        record.failureReason,
        record.blobKey,
        idempotencyKey,
        record.createdBy,
        // Serialized on purpose: the statement must carry no caller `Date`
        // object. `updated_at` is the sync watermark and is stamped by
        // `now()`; keeping the application clock out of the parameter list
        // makes that the only clock value bound to the row (S16).
        record.createdAt.toISOString(),
        record.deletedAt,
        record.recoveryPolicy ?? null,
        record.personalSource ?? null
      ]
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async get(tenantId: string, id: string): Promise<ArtifactRecord | null> {
    const result = await this.queryOwner.query<ArtifactRow>(
      'SELECT * FROM artifacts WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    const record = result.rows[0] ? toRecord(result.rows[0]) : null;
    if (record)
      await this.connectionState.access?.({ tenantId, userId: record.createdBy }, id, false);
    return record;
  }

  async getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const result = await this.queryOwner.query<ArtifactRow>(
      'SELECT * FROM artifacts WHERE tenant_id=$1 AND id = ANY($2::text[])',
      [tenantId, unique]
    );
    const records = result.rows.map(toRecord);
    if (this.connectionState.access)
      for (const record of records)
        await this.connectionState.access(
          { tenantId, userId: record.createdBy },
          record.id,
          false
        );
    return records;
  }

  async findById(id: string): Promise<ArtifactRecord | null> {
    const result = await this.queryOwner.query<ArtifactRow>('SELECT * FROM artifacts WHERE id=$1', [
      id
    ]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async readPublicationKey(tenantId: string, id: string): Promise<string | null> {
    const result = await this.queryOwner.query<{ idempotency_key: string | null }>(
      'SELECT idempotency_key FROM artifacts WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return result.rows[0]?.idempotency_key ?? null;
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null> {
    const result = await this.queryOwner.query<ArtifactRow>(
      'SELECT * FROM artifacts WHERE tenant_id=$1 AND idempotency_key=$2',
      [tenantId, key]
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async findLiveByDigest(tenantId: string, digest: string): Promise<ArtifactRecord | null> {
    const result = await this.queryOwner.query<ArtifactRow>(
      `SELECT * FROM artifacts
       WHERE tenant_id=$1 AND digest=$2 AND status='available'
       ORDER BY created_at, id LIMIT 1`,
      [tenantId, digest]
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async list(
    tenantId: string,
    options: Parameters<ArtifactMetaStore['list']>[1]
  ): Promise<ArtifactRecord[]> {
    const values: unknown[] = [tenantId, options.limit];
    let clause = '';
    if (options.status !== undefined) {
      values.push(options.status);
      clause = 'AND status=$3';
    }
    if (options.excludePackageAssets)
      clause += " AND (idempotency_key IS NULL OR idempotency_key NOT LIKE 'standard:%')";
    const result = await this.queryOwner.query<ArtifactRow>(
      `SELECT * FROM artifacts WHERE tenant_id=$1 ${clause} ORDER BY created_at, id LIMIT $2`,
      values
    );
    return result.rows.map(toRecord);
  }

  async updateStatus(
    tenantId: string,
    id: string,
    patch: {
      status: ArtifactRecord['status'];
      digest?: string | null;
      sizeBytes?: number;
      blobKey?: string | null;
      failureReason?: string | null;
      deletedAt?: Date | null;
    },
    // Kept for the shared store port; this host stamps `updated_at` from the
    // database clock (S16).
    _now: Date
  ): Promise<boolean> {
    const current = await this.get(tenantId, id);
    if (current)
      await this.connectionState.access?.({ tenantId, userId: current.createdBy }, id, true);
    const sets: string[] = ['status=$3', 'updated_at=now()'];
    const values: unknown[] = [tenantId, id, patch.status];
    const push = (column: string, value: unknown): void => {
      values.push(value);
      sets.push(`${column}=$${values.length}`);
    };
    if (patch.digest !== undefined) push('digest', patch.digest);
    if (patch.sizeBytes !== undefined) push('size_bytes', patch.sizeBytes);
    if (patch.blobKey !== undefined) push('blob_key', patch.blobKey);
    if (patch.failureReason !== undefined) push('failure_reason', patch.failureReason);
    if (patch.deletedAt !== undefined) push('deleted_at', patch.deletedAt);
    const result = await this.queryOwner.query(
      `UPDATE artifacts SET ${sets.join(', ')} WHERE tenant_id=$1 AND id=$2 AND (status!='deleted' OR $3='deleted')`,
      values
    );
    return result.rowCount === 1;
  }

  async countLiveByBlobKey(blobKey: string): Promise<number> {
    const result = await this.queryOwner.query<{ count: string }>(
      `SELECT count(*) AS count FROM artifacts
       WHERE blob_key=$1 AND status NOT IN ('failed','deleted')`,
      [blobKey]
    );
    return Number(result.rows[0]!.count);
  }

  async listCollectable(limit: number): Promise<ArtifactRecord[]> {
    const result = await this.queryOwner.query<ArtifactRow>(
      `SELECT * FROM artifacts
       WHERE blob_key IS NOT NULL AND status IN ('failed','deleted')
       ORDER BY updated_at, id LIMIT $1`,
      [limit]
    );
    return result.rows.map(toRecord);
  }

  async scanByStatus(
    status: ArtifactRecord['status'],
    limit: number,
    afterId = ''
  ): Promise<ArtifactRecord[]> {
    const result = await this.queryOwner.query<ArtifactRow>(
      'SELECT * FROM artifacts WHERE status = $1 AND id > $2 ORDER BY id LIMIT $3',
      [status, afterId, limit]
    );
    return result.rows.map(toRecord);
  }
}
