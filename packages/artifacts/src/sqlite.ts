import type { ArtifactHandoffMetadata, ArtifactHandoffActor } from './handoff.js';
import { ArtifactError } from './types.js';
import type { SqliteDriverPort, SqliteDriverValue as SqliteValue } from '@keeco/storage/driver';
import type { ArtifactMetaStore } from './store.js';
import type { ArtifactRecord } from './types.js';

const decode = (row: Record<string, SqliteValue> | undefined): ArtifactRecord | null => {
  if (!row) return null;
  const record = JSON.parse(String(row['record'])) as ArtifactRecord;
  return {
    ...record,
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
    deletedAt: record.deletedAt === null ? null : new Date(record.deletedAt)
  };
};

/** Same domain protocol as PG. This adapter borrows the desktop's sole DB owner. */
export class SqliteArtifactMetaStore implements ArtifactMetaStore {
  private authorityAccess:
    ((actor: ArtifactHandoffActor, id: string, write: boolean) => Promise<void>) | undefined;
  readonly authorityHandoff: ArtifactHandoffMetadata = {
    bindAccess: (check) => {
      if (this.authorityAccess) throw new Error('artifact_authority_already_bound');
      this.authorityAccess = check;
    },
    assertVacant: async (id) => {
      if (await this.findById(id))
        throw new ArtifactError('artifact_invalid', 'Artifact identity already exists');
    },
    stage: async (actor, id, transferId, digest, record, publicationId) => {
      await this.database.transaction([
        {
          sql: `INSERT INTO artifact_handoff_staging(transfer_id,tenant_id,owner_user_id,artifact_id,digest,record,publication_id)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(transfer_id) DO UPDATE SET transfer_id=excluded.transfer_id,publication_id=excluded.publication_id
          WHERE tenant_id=excluded.tenant_id AND owner_user_id=excluded.owner_user_id AND artifact_id=excluded.artifact_id
          AND digest=excluded.digest AND record=excluded.record AND (publication_id IS NULL OR publication_id=excluded.publication_id) RETURNING transfer_id`,
          params: [
            transferId,
            actor.tenantId,
            actor.userId,
            id,
            digest,
            JSON.stringify(record),
            publicationId
          ],
          expectRows: 1
        }
      ]);
    },
    activation: async (actor, id, transferId, digest) => {
      const row = (
        await this.database.query(
          `SELECT record,publication_id FROM artifact_handoff_staging
        WHERE transfer_id=? AND tenant_id=? AND owner_user_id=? AND artifact_id=? AND digest=?`,
          [transferId, actor.tenantId, actor.userId, id, digest]
        )
      ).rows[0];
      if (!row) throw new ArtifactError('artifact_not_found', 'Artifact preparation unavailable');
      const record = decode(row)!;
      return [
        {
          sql: `INSERT INTO artifacts(id,tenant_id,idempotency_key,status,digest,blob_key,updated_at,record)
          SELECT ?,?,NULL,'available',?,?,?,? WHERE EXISTS
          (SELECT 1 FROM artifacts WHERE tenant_id=? AND id=? AND status='available' AND blob_key=? AND digest=?) RETURNING id`,
          params: [
            id,
            actor.tenantId,
            record.digest,
            record.blobKey,
            record.updatedAt.getTime(),
            JSON.stringify(record),
            actor.tenantId,
            String(row.publication_id),
            record.blobKey,
            record.digest
          ],
          expectRows: 1
        },
        this.retireHandoffPublication(actor, transferId),
        { sql: 'DELETE FROM artifact_handoff_staging WHERE transfer_id=?', params: [transferId] }
      ];
    },
    discard: async (actor, transferId) => {
      await this.database.transaction([
        this.retireHandoffPublication(actor, transferId),
        {
          sql: 'DELETE FROM artifact_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=?',
          params: [transferId, actor.tenantId, actor.userId]
        }
      ]);
    }
  };
  private retireHandoffPublication(actor: ArtifactHandoffActor, transferId: string) {
    const now = new Date();
    return {
      sql: `UPDATE artifacts SET status='deleted',blob_key=NULL,updated_at=?,
      record=json_set(record,'$.status','deleted','$.blobKey',NULL,'$.deletedAt',?,'$.updatedAt',?)
      WHERE id=(SELECT publication_id FROM artifact_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=?)
      AND tenant_id=? AND created_by=?`,
      params: [
        now.getTime(),
        now.toISOString(),
        now.toISOString(),
        transferId,
        actor.tenantId,
        actor.userId,
        actor.tenantId,
        actor.userId
      ]
    };
  }
  async storageUsage(owner?: { tenantId: string; createdBy?: string }) {
    const result = await this.database.query(
      `SELECT
      COALESCE(sum(CASE WHEN status='available' OR (status IN ('failed','deleted') AND blob_key IS NOT NULL) THEN json_extract(record,'$.sizeBytes') ELSE 0 END),0) AS bytes,
      sum(CASE WHEN status IN ('uploading','verifying') THEN 1 ELSE 0 END) AS uploads
      FROM artifacts WHERE (? IS NULL OR tenant_id=?) AND (? IS NULL OR json_extract(record,'$.createdBy')=?)`,
      [
        owner?.tenantId ?? null,
        owner?.tenantId ?? null,
        owner?.createdBy ?? null,
        owner?.createdBy ?? null
      ]
    );
    return {
      bytes: Number(result.rows[0]?.['bytes'] ?? 0),
      uploads: Number(result.rows[0]?.['uploads'] ?? 0)
    };
  }
  constructor(
    private readonly database: Pick<
      SqliteDriverPort,
      'query' | 'transaction' | 'coordinate' | 'migrate'
    >
  ) {}
  async initialize(): Promise<void> {
    const version = Number(
      (
        await this.database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'artifacts'
        ])
      ).rows[0]?.['version'] ?? 0
    );
    if (version <= 1)
      await this.database.migrate('artifacts', 1, [
        {
          sql: `CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, idempotency_key TEXT,
        status TEXT NOT NULL CHECK(status IN ('uploading','verifying','available','failed','deleted')),
        digest TEXT, blob_key TEXT, updated_at INTEGER NOT NULL, record TEXT NOT NULL CHECK(json_valid(record)),
        UNIQUE(tenant_id,idempotency_key))`
        },
        { sql: 'CREATE INDEX IF NOT EXISTS artifacts_digest_live ON artifacts(digest,status)' },
        { sql: 'CREATE INDEX IF NOT EXISTS artifacts_blob_live ON artifacts(blob_key,status)' },
        { sql: 'CREATE INDEX IF NOT EXISTS artifacts_interrupted ON artifacts(status,updated_at)' }
      ]);
    await this.database.migrate('artifact-authority-staging', 1, [
      {
        sql: `CREATE TABLE artifact_handoff_staging(
      transfer_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,artifact_id TEXT NOT NULL,
      digest TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)))`
      }
    ]);
    await this.database.migrate('artifact-handoff-publication', 1, [
      { sql: 'ALTER TABLE artifact_handoff_staging ADD COLUMN publication_id TEXT' }
    ]);
    // Keep the JSON record authoritative; expose its metadata through generated
    // columns for the shared sync projection without duplicating mutable data.
    await this.database.migrate('artifacts', 2, [
      {
        sql: "ALTER TABLE artifacts ADD COLUMN name TEXT GENERATED ALWAYS AS (json_extract(record,'$.name')) VIRTUAL"
      },
      {
        sql: "ALTER TABLE artifacts ADD COLUMN media_type TEXT GENERATED ALWAYS AS (json_extract(record,'$.mediaType')) VIRTUAL"
      },
      {
        sql: "ALTER TABLE artifacts ADD COLUMN size_bytes INTEGER GENERATED ALWAYS AS (json_extract(record,'$.sizeBytes')) VIRTUAL"
      },
      {
        sql: "ALTER TABLE artifacts ADD COLUMN created_by TEXT GENERATED ALWAYS AS (json_extract(record,'$.createdBy')) VIRTUAL"
      }
    ]);
    // One-time upgrade of records created by the original trusted managed-import port.
    // New recovery markers alone do not classify data as personal.
    await this.database.migrate('artifact-personal-provenance', 1, [
      {
        sql: `UPDATE artifacts SET record=json_set(record,'$.personalSource','personal-file-v1')
       WHERE json_extract(record,'$.personalSource') IS NULL AND
       (json_extract(record,'$.recoveryPolicy')='retire-on-interruption'
        OR substr(idempotency_key,1,length('document-host:' || created_by || ':'))='document-host:' || created_by || ':')`
      }
    ]);
  }
  coordinate<T>(key: string, work: (store: ArtifactMetaStore) => Promise<T>): Promise<T> {
    return this.database.coordinate(`artifact:${key}`, () => work(this));
  }
  async insert(
    record: ArtifactRecord,
    idempotencyKey: string | null
  ): Promise<ArtifactRecord | null> {
    const result = await this.database.query(
      `INSERT INTO artifacts
      (id,tenant_id,idempotency_key,status,digest,blob_key,updated_at,record) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,idempotency_key) DO NOTHING RETURNING record`,
      [
        record.id,
        record.tenantId,
        idempotencyKey,
        record.status,
        record.digest,
        record.blobKey,
        record.updatedAt.getTime(),
        JSON.stringify(record)
      ]
    );
    return decode(result.rows[0]);
  }
  async get(tenantId: string, id: string) {
    return decode(
      (
        await this.database.query('SELECT record FROM artifacts WHERE tenant_id=? AND id=?', [
          tenantId,
          id
        ])
      ).rows[0]
    );
  }
  async getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return (
      await this.database.query(
        `SELECT record FROM artifacts WHERE tenant_id=? AND id IN (${unique.map(() => '?').join(',')})`,
        [tenantId, ...unique]
      )
    ).rows.map((row) => decode(row)!);
  }
  async findById(id: string) {
    return decode(
      (await this.database.query('SELECT record FROM artifacts WHERE id=?', [id])).rows[0]
    );
  }
  async findByIdempotencyKey(tenantId: string, key: string) {
    return decode(
      (
        await this.database.query(
          'SELECT record FROM artifacts WHERE tenant_id=? AND idempotency_key=?',
          [tenantId, key]
        )
      ).rows[0]
    );
  }
  async readPublicationKey(tenantId: string, id: string): Promise<string | null> {
    const result = await this.database.query(
      'SELECT idempotency_key FROM artifacts WHERE tenant_id=? AND id=?',
      [tenantId, id]
    );
    const key = result.rows[0]?.['idempotency_key'];
    return typeof key === 'string' ? key : null;
  }
  async findLiveByDigest(tenantId: string, digest: string) {
    return decode(
      (
        await this.database.query(
          "SELECT record FROM artifacts WHERE tenant_id=? AND digest=? AND status='available' ORDER BY id LIMIT 1",
          [tenantId, digest]
        )
      ).rows[0]
    );
  }
  async findLiveBlob(digest: string): Promise<string | null> {
    return (
      ((
        await this.database.query(
          "SELECT blob_key FROM artifacts WHERE digest=? AND status='available' AND blob_key IS NOT NULL ORDER BY id LIMIT 1",
          [digest]
        )
      ).rows[0]?.['blob_key'] as string | undefined) ?? null
    );
  }
  async list(tenantId: string, options: Parameters<ArtifactMetaStore['list']>[1]) {
    return (
      await this.database.query(
        `SELECT record FROM artifacts WHERE tenant_id=? AND (? IS NULL OR status=?)
        ${options.excludePackageAssets ? "AND (idempotency_key IS NULL OR substr(idempotency_key,1,9)<>'standard:')" : ''}
        ORDER BY id LIMIT ?`,
        [tenantId, options.status ?? null, options.status ?? null, options.limit]
      )
    ).rows.map((row) => decode(row)!);
  }
  async updateStatus(
    tenantId: string,
    id: string,
    patch: Parameters<ArtifactMetaStore['updateStatus']>[2],
    now: Date
  ): Promise<boolean> {
    const current = await this.get(tenantId, id);
    if (current) await this.authorityAccess?.({ tenantId, userId: current.createdBy }, id, true);
    const json = JSON.stringify({ ...patch, updatedAt: now.toISOString() });
    const sets = ['status=?', 'updated_at=?', 'record=json_patch(record,?)'];
    const params: SqliteValue[] = [patch.status, now.getTime(), json];
    // json_patch deletes explicit null properties; json_set preserves the record shape.
    sets[2] = `record=json_set(record,${Object.keys(JSON.parse(json))
      .map(() => '?,json(?)')
      .join(',')})`;
    params.pop();
    for (const [key, value] of Object.entries(JSON.parse(json)))
      params.push(`$.${key}`, JSON.stringify(value));
    if (patch.digest !== undefined) {
      sets.push('digest=?');
      params.push(patch.digest);
    }
    if (patch.blobKey !== undefined) {
      sets.push('blob_key=?');
      params.push(patch.blobKey);
    }
    params.push(tenantId, id, patch.status);
    return (
      (
        await this.database.query(
          `UPDATE artifacts SET ${sets.join(',')} WHERE tenant_id=? AND id=? AND (status!='deleted' OR ?='deleted')`,
          params
        )
      ).changes === 1
    );
  }
  async countLiveByBlobKey(blobKey: string) {
    return Number(
      (
        await this.database.query(
          "SELECT count(*) AS n FROM artifacts WHERE blob_key=? AND status NOT IN ('failed','deleted')",
          [blobKey]
        )
      ).rows[0]?.['n'] ?? 0
    );
  }
  async listCollectable(limit: number) {
    return (
      await this.database.query(
        "SELECT record FROM artifacts WHERE blob_key IS NOT NULL AND status IN ('failed','deleted') ORDER BY updated_at,id LIMIT ?",
        [limit]
      )
    ).rows.map((row) => decode(row)!);
  }
  async listInterrupted(before: Date, limit: number) {
    return (
      await this.database.query(
        "SELECT record FROM artifacts WHERE status IN ('uploading','verifying') AND updated_at<? ORDER BY updated_at,id LIMIT ?",
        [before.getTime(), limit]
      )
    ).rows.map((row) => decode(row)!);
  }
  async scanByStatus(status: ArtifactRecord['status'], limit: number, afterId = '') {
    return (
      await this.database.query(
        'SELECT record FROM artifacts WHERE status=? AND id>? ORDER BY id LIMIT ?',
        [status, afterId, limit]
      )
    ).rows.map((row) => decode(row)!);
  }
}
