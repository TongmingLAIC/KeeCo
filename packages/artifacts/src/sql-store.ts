import {
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { ArtifactHandoffActor, ArtifactHandoffMetadata } from './handoff.js';
import type { ArtifactMetaStore } from './store.js';
import { ArtifactError, type ArtifactRecord } from './types.js';

export const artifactsTable = defineTable({
  name: 'artifacts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    name: { type: 'text' },
    media_type: { type: 'text' },
    size_bytes: { type: 'integer' },
    digest: { type: 'text', nullable: true },
    status: { type: 'text' },
    failure_reason: { type: 'text', nullable: true },
    blob_key: { type: 'text', nullable: true },
    idempotency_key: { type: 'text', nullable: true },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    deleted_at: { type: 'timestamp', nullable: true },
    recovery_policy: { type: 'text', nullable: true },
    personal_source: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'idempotency_key']]
});

export const artifactHandoffStagingTable = defineTable({
  name: 'artifact_handoff_staging',
  columns: {
    transfer_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    artifact_id: { type: 'text' },
    digest: { type: 'text' },
    record: { type: 'json' },
    publication_id: { type: 'text' }
  }
});

const COLUMNS =
  'id,tenant_id,name,media_type,size_bytes,digest,status,failure_reason,blob_key,created_by,created_at,updated_at,deleted_at,recovery_policy,personal_source';

const optional = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function decode(row: Record<string, EngineValue>): ArtifactRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    name: String(row['name']),
    mediaType: String(row['media_type']),
    sizeBytes: Number(row['size_bytes']),
    digest: optional(row['digest']),
    status: String(row['status']) as ArtifactRecord['status'],
    failureReason: optional(row['failure_reason']),
    ...(row['recovery_policy']
      ? { recoveryPolicy: String(row['recovery_policy']) as 'retire-on-interruption' }
      : {}),
    ...(row['personal_source']
      ? { personalSource: String(row['personal_source']) as 'personal-file-v1' }
      : {}),
    blobKey: optional(row['blob_key']),
    createdBy: String(row['created_by']),
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at'])),
    deletedAt: row['deleted_at'] === null ? null : new Date(String(row['deleted_at']))
  };
}

type AccessCheck = Parameters<ArtifactHandoffMetadata['bindAccess']>[0];
type AccessInvolved = Parameters<ArtifactHandoffMetadata['bindAccess']>[1];

/**
 * Artifact metadata on every host; the host supplies the engine. `coordinate`
 * holds its key across byte IO, so a host whose engine would hold a
 * transaction open for that passes a `coordinator` that does not.
 */
export class SqlArtifactMetaStore implements ArtifactMetaStore {
  private readonly coordinator: StorageEngine;
  private binding: { access?: AccessCheck; involved?: AccessInvolved } = {};

  constructor(
    private readonly engine: StorageEngine,
    coordinator?: StorageEngine
  ) {
    this.coordinator = coordinator ?? engine;
  }

  readonly authorityHandoff: ArtifactHandoffMetadata = {
    bindAccess: (check, involved) => {
      if (this.binding.access) throw new Error('artifact_authority_already_bound');
      this.binding = { access: check, involved };
    },
    assertVacant: async (id) => {
      if ((await this.engine.query('SELECT 1 FROM artifacts WHERE id=?', [id])).rows.length)
        throw new ArtifactError('artifact_invalid', 'Artifact identity already exists');
    },
    stage: async (actor, id, transferId, digest, record, publicationId) => {
      const { rows } = await this.engine.query(
        `INSERT INTO artifact_handoff_staging(transfer_id,tenant_id,owner_user_id,artifact_id,digest,record,publication_id)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(transfer_id) DO UPDATE SET transfer_id=excluded.transfer_id
        WHERE artifact_handoff_staging.tenant_id=excluded.tenant_id AND artifact_handoff_staging.owner_user_id=excluded.owner_user_id
        AND artifact_handoff_staging.artifact_id=excluded.artifact_id AND artifact_handoff_staging.digest=excluded.digest
        AND artifact_handoff_staging.record=excluded.record AND artifact_handoff_staging.publication_id=excluded.publication_id RETURNING transfer_id`,
        [
          transferId,
          actor.tenantId,
          actor.userId,
          id,
          digest,
          JSON.stringify(record),
          publicationId
        ]
      );
      if (rows.length !== 1)
        throw new ArtifactError('artifact_invalid', 'Artifact preparation conflict');
    },
    activation: async (actor, id, transferId, digest) => {
      const row = (
        await this.engine.query(
          `SELECT record,publication_id FROM artifact_handoff_staging
          WHERE transfer_id=? AND tenant_id=? AND owner_user_id=? AND artifact_id=? AND digest=?`,
          [transferId, actor.tenantId, actor.userId, id, digest]
        )
      ).rows[0];
      if (!row) throw new ArtifactError('artifact_not_found', 'Artifact preparation unavailable');
      const staged = JSON.parse(String(row['record'])) as ArtifactRecord;
      return [
        {
          sql: `INSERT INTO artifacts(id,tenant_id,name,media_type,size_bytes,digest,status,blob_key,created_by,created_at,updated_at,personal_source)
          SELECT ?,?,?,?,?,?,'available',?,?,?,?,? WHERE EXISTS
          (SELECT 1 FROM artifacts WHERE tenant_id=? AND id=? AND created_by=? AND status='available' AND blob_key=? AND digest=? AND size_bytes=?) RETURNING id`,
          params: [
            id,
            actor.tenantId,
            staged.name,
            staged.mediaType,
            staged.sizeBytes,
            staged.digest,
            staged.blobKey,
            actor.userId,
            new Date(staged.createdAt).toISOString(),
            new Date(staged.updatedAt).toISOString(),
            staged.personalSource ?? null,
            actor.tenantId,
            String(row['publication_id']),
            actor.userId,
            staged.blobKey,
            staged.digest,
            staged.sizeBytes
          ],
          expectRows: 1
        },
        this.retireHandoffPublication(actor, transferId),
        {
          sql: 'DELETE FROM artifact_handoff_staging WHERE transfer_id=?',
          params: [transferId],
          expectRows: 1
        }
      ];
    },
    discard: async (actor, transferId) => {
      await this.engine.transaction([
        this.retireHandoffPublication(actor, transferId),
        {
          sql: 'DELETE FROM artifact_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=?',
          params: [transferId, actor.tenantId, actor.userId]
        }
      ]);
    }
  };

  private retireHandoffPublication(
    actor: ArtifactHandoffActor,
    transferId: string
  ): { sql: string; params: EngineValue[] } {
    const now = new Date().toISOString();
    return {
      sql: `UPDATE artifacts SET status='deleted',blob_key=NULL,deleted_at=?,updated_at=?
      WHERE id=(SELECT publication_id FROM artifact_handoff_staging WHERE transfer_id=? AND tenant_id=? AND owner_user_id=?)
      AND tenant_id=? AND created_by=?`,
      params: [now, now, transferId, actor.tenantId, actor.userId, actor.tenantId, actor.userId]
    };
  }

  private async rows(sql: string, params: readonly EngineValue[]): Promise<ArtifactRecord[]> {
    return (await this.engine.query(sql, params)).rows.map(decode);
  }

  private async one(sql: string, params: readonly EngineValue[]) {
    return (await this.rows(sql, params))[0] ?? null;
  }

  async storageUsage(owner?: { tenantId: string; createdBy?: string }) {
    const tenantId = owner?.tenantId ?? null;
    const createdBy = owner?.createdBy ?? null;
    const row = (
      await this.engine.query(
        `SELECT
        COALESCE(sum(CASE WHEN status='available' OR (status IN ('failed','deleted') AND blob_key IS NOT NULL) THEN size_bytes ELSE 0 END),0) AS bytes,
        COALESCE(sum(CASE WHEN status IN ('uploading','verifying') THEN 1 ELSE 0 END),0) AS uploads
        FROM artifacts WHERE (blob_key IS NULL OR blob_key NOT LIKE 'originals/%')
          AND (CAST(? AS TEXT) IS NULL OR tenant_id=?) AND (CAST(? AS TEXT) IS NULL OR created_by=?)`,
        [tenantId, tenantId, createdBy, createdBy]
      )
    ).rows[0];
    return { bytes: Number(row?.['bytes'] ?? 0), uploads: Number(row?.['uploads'] ?? 0) };
  }

  coordinate<T>(
    key: string,
    work: (store: ArtifactMetaStore) => Promise<T>,
    namespace: 'artifact' | 'deployment' = 'artifact'
  ): Promise<T> {
    return this.coordinator.coordinate(
      `${namespace === 'artifact' ? 'artifact' : 'artifact-deployment'}/${key}`,
      () => {
        // Work under the key runs on the coordinator, outside any transaction of the caller.
        const scoped = new SqlArtifactMetaStore(this.coordinator);
        scoped.binding = this.binding;
        return work(scoped);
      }
    );
  }

  listInterrupted(before: Date, limit: number): Promise<ArtifactRecord[]> {
    return this.rows(
      `SELECT ${COLUMNS} FROM artifacts WHERE status IN ('uploading','verifying') AND updated_at<? ORDER BY updated_at,id LIMIT ?`,
      [before.toISOString(), limit]
    );
  }

  async findLiveBlob(digest: string, afterKey = ''): Promise<string | null> {
    const row = (
      await this.engine.query(
        "SELECT blob_key FROM artifacts WHERE digest=? AND status='available' AND blob_key>? AND blob_key NOT LIKE 'originals/%' ORDER BY blob_key LIMIT 1",
        [digest, afterKey]
      )
    ).rows[0];
    return optional(row?.['blob_key']);
  }

  /** `updated_at` is the sync watermark; the Web host's database restamps it from its own clock. */
  async insert(
    record: ArtifactRecord,
    idempotencyKey: string | null
  ): Promise<ArtifactRecord | null> {
    return this.one(
      `INSERT INTO artifacts (id,tenant_id,name,media_type,size_bytes,digest,status,failure_reason,blob_key,
        idempotency_key,created_by,created_at,updated_at,deleted_at,recovery_policy,personal_source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id,idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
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
        record.createdAt.toISOString(),
        record.updatedAt.toISOString(),
        record.deletedAt?.toISOString() ?? null,
        record.recoveryPolicy ?? null,
        record.personalSource ?? null
      ]
    );
  }

  async get(tenantId: string, id: string): Promise<ArtifactRecord | null> {
    const record = await this.one(`SELECT ${COLUMNS} FROM artifacts WHERE tenant_id=? AND id=?`, [
      tenantId,
      id
    ]);
    if (record) await this.binding.access?.({ tenantId, userId: record.createdBy }, id, false);
    return record;
  }

  /** The lookup tag only narrows candidates. The host must authenticate each grant. */
  async *originalGrants(actor: { tenantId: string; userId: string }, tag: string) {
    if (!/^[a-f0-9]{64}$/.test(tag)) throw new Error('invalid_original_tag');
    let before = '';
    for (;;) {
      const page = await this.engine.query(
        `SELECT id FROM artifacts WHERE tenant_id=? AND created_by=? AND status='available'
         AND blob_key LIKE 'originals/%' AND (blob_key LIKE ? OR blob_key NOT LIKE '%.%.%')
         AND (?='' OR id<?) ORDER BY id DESC LIMIT 32`,
        [actor.tenantId, actor.userId, `%.${tag}.%`, before, before]
      );
      for (const row of page.rows) {
        before = String(row['id']);
        const record = await this.get(actor.tenantId, before);
        if (
          record?.createdBy === actor.userId &&
          record.status === 'available' &&
          record.blobKey?.startsWith('originals/')
        )
          yield record;
      }
      if (page.rows.length < 32) return;
    }
  }

  async getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const records = await this.rows(
      `SELECT ${COLUMNS} FROM artifacts WHERE tenant_id=? AND id IN (${unique.map(() => '?').join(',')})`,
      [tenantId, ...unique]
    );
    const { access, involved } = this.binding;
    if (access)
      for (const [userId, owned] of byCreator(records)) {
        const actor = { tenantId, userId };
        const checked = involved
          ? await involved(
              actor,
              owned.map((record) => record.id)
            )
          : null;
        for (const record of owned)
          if (!checked || checked.has(record.id)) await access(actor, record.id, false);
      }
    return records;
  }

  findById(id: string): Promise<ArtifactRecord | null> {
    return this.one(`SELECT ${COLUMNS} FROM artifacts WHERE id=?`, [id]);
  }

  async readPublicationKey(tenantId: string, id: string): Promise<string | null> {
    const row = (
      await this.engine.query('SELECT idempotency_key FROM artifacts WHERE tenant_id=? AND id=?', [
        tenantId,
        id
      ])
    ).rows[0];
    return optional(row?.['idempotency_key']);
  }

  /** Who published the rows that hold this id, digest or blob key; never authorizes reads. */
  async publicationOwners(fact: {
    artifactId: string;
    digest: string | null;
    blobKey: string | null;
  }) {
    const { rows } = await this.engine.query(
      'SELECT tenant_id,created_by,idempotency_key FROM artifacts WHERE (id=? OR digest=? OR blob_key=?) AND idempotency_key IS NOT NULL',
      [fact.artifactId, fact.digest, fact.blobKey]
    );
    return rows.map((row) => ({
      tenantId: String(row['tenant_id']),
      createdBy: String(row['created_by']),
      idempotencyKey: String(row['idempotency_key'])
    }));
  }

  findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null> {
    return this.one(`SELECT ${COLUMNS} FROM artifacts WHERE tenant_id=? AND idempotency_key=?`, [
      tenantId,
      key
    ]);
  }

  findLiveByDigest(tenantId: string, digest: string): Promise<ArtifactRecord | null> {
    return this.one(
      `SELECT ${COLUMNS} FROM artifacts WHERE tenant_id=? AND digest=? AND status='available' AND blob_key NOT LIKE 'originals/%' ORDER BY created_at,id LIMIT 1`,
      [tenantId, digest]
    );
  }

  list(
    tenantId: string,
    options: Parameters<ArtifactMetaStore['list']>[1]
  ): Promise<ArtifactRecord[]> {
    const status = options.status ?? null;
    return this.rows(
      `SELECT ${COLUMNS} FROM artifacts WHERE tenant_id=? AND (CAST(? AS TEXT) IS NULL OR status=?)
      ${options.excludePackageAssets ? "AND (idempotency_key IS NULL OR substr(idempotency_key,1,9)<>'standard:')" : ''}
      ORDER BY created_at,id LIMIT ?`,
      [tenantId, status, status, options.limit]
    );
  }

  async updateStatus(
    tenantId: string,
    id: string,
    patch: Parameters<ArtifactMetaStore['updateStatus']>[2],
    now: Date
  ): Promise<boolean> {
    const current = await this.get(tenantId, id);
    if (current) await this.binding.access?.({ tenantId, userId: current.createdBy }, id, true);
    const sets = ['status=?', 'updated_at=?'];
    const params: EngineValue[] = [patch.status, now.toISOString()];
    const set = (column: string, value: EngineValue) => {
      sets.push(`${column}=?`);
      params.push(value);
    };
    if (patch.digest !== undefined) set('digest', patch.digest);
    if (patch.sizeBytes !== undefined) set('size_bytes', patch.sizeBytes);
    if (patch.blobKey !== undefined) set('blob_key', patch.blobKey);
    if (patch.failureReason !== undefined) set('failure_reason', patch.failureReason);
    if (patch.deletedAt !== undefined) set('deleted_at', patch.deletedAt?.toISOString() ?? null);
    const { changes } = await this.engine.query(
      `UPDATE artifacts SET ${sets.join(',')} WHERE tenant_id=? AND id=? AND (status<>'deleted' OR CAST(? AS TEXT)='deleted')`,
      [...params, tenantId, id, patch.status]
    );
    return changes === 1;
  }

  async hasBlobClaim(blobKey: string, exceptId?: string): Promise<boolean> {
    const except = exceptId ?? null;
    const { rows } = await this.engine.query(
      'SELECT 1 AS claimed FROM artifacts WHERE blob_key=? AND (CAST(? AS TEXT) IS NULL OR id<>?) LIMIT 1',
      [blobKey, except, except]
    );
    return rows.length > 0;
  }

  listCollectable(limit: number): Promise<ArtifactRecord[]> {
    return this.rows(
      `SELECT ${COLUMNS} FROM artifacts WHERE blob_key IS NOT NULL AND status IN ('failed','deleted') ORDER BY updated_at,id LIMIT ?`,
      [limit]
    );
  }

  scanByStatus(
    status: ArtifactRecord['status'],
    limit: number,
    afterId = ''
  ): Promise<ArtifactRecord[]> {
    return this.rows(
      `SELECT ${COLUMNS} FROM artifacts WHERE status=? AND id>? ORDER BY id LIMIT ?`,
      [status, afterId, limit]
    );
  }
}

type SqliteArtifactHost = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
>;

const isoFromMillis = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',${column}/1000.0,'unixepoch')`;

/** A SQLite host creates the artifact schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteArtifactMetaStore(
  database: SqliteArtifactHost
): Promise<SqlArtifactMetaStore> {
  const version = Number(
    (
      await database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
        'artifacts'
      ])
    ).rows[0]?.['version'] ?? 0
  );
  if (version <= 1)
    await database.migrate('artifacts', 1, [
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
  await database.migrate('artifact-authority-staging', 1, [
    {
      sql: `CREATE TABLE artifact_handoff_staging(
      transfer_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,artifact_id TEXT NOT NULL,
      digest TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)))`
    }
  ]);
  await database.migrate('artifact-handoff-publication', 1, [
    { sql: 'ALTER TABLE artifact_handoff_staging ADD COLUMN publication_id TEXT' }
  ]);
  await database.migrate('artifacts', 2, [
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
  await database.migrate('artifact-personal-provenance', 1, [
    {
      sql: `UPDATE artifacts SET record=json_set(record,'$.personalSource','personal-file-v1')
       WHERE json_extract(record,'$.personalSource') IS NULL AND
       (json_extract(record,'$.recoveryPolicy')='retire-on-interruption'
        OR substr(idempotency_key,1,length('document-host:' || created_by || ':'))='document-host:' || created_by || ':')`
    }
  ]);
  // Rows move out of the JSON record into the columns the Web host stores.
  // A staged handoff without a publication could never activate, so it is not kept.
  await database.migrate(
    'artifact-columns',
    1,
    [
      {
        sql: `CREATE TABLE artifact_columns (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, digest TEXT,
        status TEXT NOT NULL CHECK(status IN ('uploading','verifying','available','failed','deleted')),
        failure_reason TEXT, blob_key TEXT, idempotency_key TEXT, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
        recovery_policy TEXT, personal_source TEXT,
        UNIQUE(tenant_id,idempotency_key))`
      },
      {
        sql: `INSERT INTO artifact_columns SELECT id,tenant_id,
        COALESCE(json_extract(record,'$.name'),''),
        COALESCE(json_extract(record,'$.mediaType'),'application/octet-stream'),
        COALESCE(json_extract(record,'$.sizeBytes'),0),digest,status,
        json_extract(record,'$.failureReason'),blob_key,idempotency_key,
        COALESCE(json_extract(record,'$.createdBy'),''),
        COALESCE(json_extract(record,'$.createdAt'),${isoFromMillis('updated_at')}),
        ${isoFromMillis('updated_at')},
        json_extract(record,'$.deletedAt'),json_extract(record,'$.recoveryPolicy'),
        json_extract(record,'$.personalSource')
        FROM artifacts`
      },
      { sql: 'DROP TABLE artifacts' },
      { sql: 'ALTER TABLE artifact_columns RENAME TO artifacts' },
      { sql: 'CREATE INDEX artifacts_digest_live ON artifacts(digest,status)' },
      { sql: 'CREATE INDEX artifacts_blob_live ON artifacts(blob_key,status)' },
      { sql: 'CREATE INDEX artifacts_interrupted ON artifacts(status,updated_at)' },
      {
        sql: `CREATE TABLE artifact_handoff_staging_columns(
        transfer_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,artifact_id TEXT NOT NULL,
        digest TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),publication_id TEXT NOT NULL)`
      },
      {
        sql: `INSERT INTO artifact_handoff_staging_columns
        SELECT transfer_id,tenant_id,owner_user_id,artifact_id,digest,record,publication_id
        FROM artifact_handoff_staging WHERE publication_id IS NOT NULL`
      },
      { sql: 'DROP TABLE artifact_handoff_staging' },
      {
        sql: 'ALTER TABLE artifact_handoff_staging_columns RENAME TO artifact_handoff_staging'
      }
    ],
    { rebuild: true }
  );
  return new SqlArtifactMetaStore(sqliteEngine(database));
}

function byCreator(records: readonly ArtifactRecord[]): Map<string, ArtifactRecord[]> {
  const groups = new Map<string, ArtifactRecord[]>();
  for (const record of records) {
    const group = groups.get(record.createdBy);
    if (group) group.push(record);
    else groups.set(record.createdBy, [record]);
  }
  return groups;
}
