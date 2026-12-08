import {
  StorageEngineError,
  sqliteCommitFence,
  sqliteEngine,
  type CommitFence,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import { migratePluginResources } from './plugin-resource-migrations.js';
import type { AppStoreDatabase } from './portable-database.js';
import { newEntityId } from '@keeco/ids';
import {
  appStoreExternalPublicationQuerySchema,
  type AppStoreOwner,
  type AppStoreExternalPublicationQuery
} from '@keeco/contracts';
import type { ArtifactReferenceFact, ArtifactReferenceRetainer } from '@keeco/artifacts';
import { AppStoreError } from './catalog.js';
import { sameOwner } from './admission.js';
import {
  EXTERNAL_SCAN_LEASE_MS,
  type ExternalIntakeDefinition,
  type ExternalJobState,
  type ExternalPublicationJob,
  type ExternalScanAttempt,
  type ExternalScanReceipt
} from './external-publication-types.js';

export interface ExternalUploadGeneration {
  id: string;
  jobId: string;
  path: string;
  digest: string;
  size: number;
  uploadKey: string;
}
export interface ExternalStoredFile {
  path: string;
  artifactId: string;
  upload: ExternalUploadGeneration;
}
const expectationFailed = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

const jobOf = (row: Record<string, unknown>): ExternalPublicationJob => ({
  definition: JSON.parse(String(row.definition_json)),
  state: JSON.parse(String(row.state_json)),
  revokedAt: row.revoked_at === null ? null : String(row.revoked_at)
});

/** Durable producer authority. DB coordination never spans scanning or artifact uploads. */
export class ExternalPublicationStore implements ArtifactReferenceRetainer {
  private readonly database: {
    query(sql: string, params?: EngineValue[]): Promise<Record<string, unknown>[]>;
    write(statements: EngineStatement[]): Promise<void>;
    coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  };
  /** `fence` is the host's commit fence over the job row a producer holds. */
  constructor(
    engine: StorageEngine,
    private readonly fence: CommitFence
  ) {
    this.database = {
      query: async (sql, params) => (await engine.query(sql, params)).rows,
      // Only a failed write predicate is a domain conflict.
      write: async (statements) => {
        try {
          await engine.transaction(statements);
        } catch (error) {
          if (expectationFailed(error)) throw new AppStoreError('app_store_revision_conflict');
          throw error;
        }
      },
      coordinate: (key, work) => engine.coordinate(key, work)
    };
  }
  coordinate<T>(key: string, work: () => Promise<T>) {
    return this.database.coordinate(key, work);
  }
  async partition(owner: AppStoreOwner): Promise<string> {
    return this.database.coordinate(`external-partition:${owner.kind}:${owner.id}`, async () => {
      const row = (
        await this.database.query(
          'SELECT partition_id FROM plugin_resource_external_partitions WHERE owner_kind=? AND owner_id=?',
          [owner.kind, owner.id]
        )
      )[0];
      if (row) return String(row.partition_id);
      const id = newEntityId();
      await this.database.write([
        {
          sql: 'INSERT INTO plugin_resource_external_partitions(owner_kind,owner_id,partition_id) VALUES(?,?,?)',
          params: [owner.kind, owner.id, id]
        }
      ]);
      return id;
    });
  }
  async lineage(owner: AppStoreOwner, id: string) {
    const row = (
      await this.database.query(
        'SELECT * FROM plugin_resource_external_lineages WHERE id=? AND owner_kind=? AND owner_id=?',
        [id, owner.kind, owner.id]
      )
    )[0];
    return row
      ? {
          id: String(row.id),
          scope: JSON.parse(String(row.original_scope_json)) as { tenantId: string; userId: string }
        }
      : null;
  }
  async byKey(owner: AppStoreOwner, key: string): Promise<ExternalPublicationJob | null> {
    const row = (
      await this.database.query(
        'SELECT * FROM plugin_resource_external_jobs WHERE owner_kind=? AND owner_id=? AND idempotency_key=?',
        [owner.kind, owner.id, key]
      )
    )[0];
    return row ? jobOf(row) : null;
  }
  async get(id: string): Promise<ExternalPublicationJob | null> {
    const row = (
      await this.database.query('SELECT * FROM plugin_resource_external_jobs WHERE id=?', [id])
    )[0];
    return row ? jobOf(row) : null;
  }
  async owned(owner: AppStoreOwner, id: string): Promise<ExternalPublicationJob> {
    const job = await this.get(id);
    if (!job || !sameOwner(owner, job.definition.owner))
      throw new AppStoreError('app_store_not_found');
    return job;
  }
  async list(
    owner: AppStoreOwner,
    input: Partial<AppStoreExternalPublicationQuery> = {}
  ): Promise<ExternalPublicationJob[]> {
    const parsed = appStoreExternalPublicationQuerySchema.safeParse(input);
    if (!parsed.success) throw new AppStoreError('app_store_invalid');
    const { after, limit } = parsed.data;
    return (
      await this.database.query(
        `SELECT * FROM plugin_resource_external_jobs WHERE owner_kind=? AND owner_id=?${after ? ' AND id<?' : ''} ORDER BY id DESC LIMIT ?`,
        [owner.kind, owner.id, ...(after ? [after] : []), limit]
      )
    ).map(jobOf);
  }
  async create(
    definition: ExternalIntakeDefinition,
    key: string,
    newLineage: boolean
  ): Promise<ExternalPublicationJob> {
    return this.database.coordinate(
      `external-intake:${definition.owner.kind}:${definition.owner.id}:${key}`,
      async () => {
        const existing = await this.byKey(definition.owner, key);
        if (existing) {
          if (existing.definition.inputDigest !== definition.inputDigest)
            throw new AppStoreError('app_store_idempotency_conflict');
          return existing;
        }
        const state: ExternalJobState = {
          authorizationId: null,
          status: 'awaiting-upload',
          mode: 'publish',
          generation: 0,
          attemptId: null,
          leaseUntil: null,
          failure: null,
          components: definition.components.map((c) => ({
            entryPath: c.entryPath,
            itemId: null,
            versionId: null,
            status: 'pending',
            failure: null,
            receipt: null
          }))
        };
        await this.database.write([
          ...(newLineage
            ? [
                {
                  sql: 'INSERT INTO plugin_resource_external_lineages(id,owner_kind,owner_id,original_scope_json) VALUES(?,?,?,?)',
                  params: [
                    definition.sourceId,
                    definition.owner.kind,
                    definition.owner.id,
                    JSON.stringify(definition.scope)
                  ]
                }
              ]
            : []),
          {
            sql: 'INSERT INTO plugin_resource_external_jobs(id,source_id,owner_kind,owner_id,idempotency_key,input_digest,definition_json,state_json,generation,status) VALUES(?,?,?,?,?,?,?,?,?,?)',
            params: [
              definition.id,
              definition.sourceId,
              definition.owner.kind,
              definition.owner.id,
              key,
              definition.inputDigest,
              JSON.stringify(definition),
              JSON.stringify(state),
              0,
              state.status
            ]
          },
          ...definition.files.map((file) => ({
            sql: 'INSERT INTO plugin_resource_external_files(job_id,path,digest,size_bytes,upload_key) VALUES(?,?,?,?,?)',
            params: [definition.id, file.path, file.digest, file.size, file.uploadKey]
          }))
        ]);
        return { definition, state, revokedAt: null };
      }
    );
  }
  async change(
    id: string,
    mutate: (job: ExternalPublicationJob) => void,
    authorization?: unknown
  ): Promise<ExternalPublicationJob> {
    return this.database.coordinate(`external-job:${id}`, async () => {
      const job = await this.get(id);
      if (!job) throw new AppStoreError('app_store_not_found');
      const previous = job.state.generation;
      mutate(job);
      const s = job.state;
      if (authorization !== undefined) s.authorizationId = newEntityId();
      await this.database.write([
        {
          sql: 'UPDATE plugin_resource_external_jobs SET state_json=?,generation=?,status=?,lease_until=?,attempt_id=?,revoked_at=? WHERE id=? AND generation=? RETURNING id',
          params: [
            JSON.stringify(s),
            s.generation,
            s.status,
            s.leaseUntil,
            s.attemptId,
            job.revokedAt,
            id,
            previous
          ],
          expectRows: 1
        },
        ...(authorization !== undefined
          ? [
              {
                sql: 'INSERT INTO plugin_resource_external_authorizations(id,job_id,proof_json) VALUES(?,?,?)',
                params: [s.authorizationId!, id, JSON.stringify(authorization)]
              }
            ]
          : [])
      ]);
      return job;
    });
  }
  async claimUpload(
    id: string,
    now = Date.now(),
    authorization?: unknown
  ): Promise<ExternalPublicationJob> {
    return this.change(
      id,
      (job) => {
        if (job.revokedAt || job.state.status !== 'awaiting-upload')
          throw new AppStoreError('app_store_operation_stale');
        if (job.state.leaseUntil !== null && job.state.leaseUntil > now)
          throw new AppStoreError('app_store_operation_pending');
        job.state.generation++;
        job.state.leaseUntil = now + EXTERNAL_SCAN_LEASE_MS;
        job.state.failure = null;
      },
      authorization
    );
  }
  async uploads(id: string, path: string): Promise<ExternalUploadGeneration[]> {
    return (
      await this.database.query(
        'SELECT definition_json FROM plugin_resource_external_uploads WHERE job_id=? AND path=? ORDER BY id DESC',
        [id, path]
      )
    ).map((r) => JSON.parse(String(r.definition_json)) as ExternalUploadGeneration);
  }
  async addUpload(job: ExternalPublicationJob, upload: ExternalUploadGeneration): Promise<void> {
    await this.guard(job, () =>
      this.database.write([
        {
          sql: 'INSERT INTO plugin_resource_external_uploads(id,job_id,path,digest,definition_json) VALUES(?,?,?,?,?)',
          params: [upload.id, job.definition.id, upload.path, upload.digest, JSON.stringify(upload)]
        }
      ])
    );
  }
  async bindFile(
    job: ExternalPublicationJob,
    upload: ExternalUploadGeneration,
    artifactId: string
  ): Promise<void> {
    await this.guard(job, async () => {
      const existing = (await this.files(job.definition.id)).find((f) => f.path === upload.path);
      if (existing) {
        if (existing.artifactId !== artifactId || existing.upload.id !== upload.id)
          throw new AppStoreError('app_store_source_drift');
        return;
      }
      await this.database.write([
        {
          sql: 'INSERT INTO plugin_resource_external_artifacts(job_id,path,artifact_id,upload_id) VALUES(?,?,?,?)',
          params: [job.definition.id, upload.path, artifactId, upload.id]
        }
      ]);
    });
  }
  async files(id: string): Promise<ExternalStoredFile[]> {
    return (
      await this.database.query(
        'SELECT a.path,a.artifact_id,u.definition_json FROM plugin_resource_external_artifacts a JOIN plugin_resource_external_uploads u ON u.id=a.upload_id WHERE a.job_id=? ORDER BY a.path',
        [id]
      )
    ).map((r) => ({
      path: String(r.path),
      artifactId: String(r.artifact_id),
      upload: JSON.parse(String(r.definition_json))
    }));
  }
  async awaitingHighWater(): Promise<string | null> {
    const row = (
      await this.database.query(
        "SELECT id FROM plugin_resource_external_jobs WHERE status='awaiting-upload' AND revoked_at IS NULL ORDER BY id DESC LIMIT 1"
      )
    )[0];
    return row ? String(row.id) : null;
  }
  async awaiting(after: string, through: string): Promise<ExternalPublicationJob[]> {
    return (
      await this.database.query(
        "SELECT * FROM plugin_resource_external_jobs WHERE status='awaiting-upload' AND revoked_at IS NULL AND id>? AND id<=? ORDER BY id LIMIT 100",
        [after, through]
      )
    ).map(jobOf);
  }
  async claim(now = Date.now()): Promise<ExternalPublicationJob | null> {
    return this.database.coordinate('external-scan-queue', async () => {
      const row = (
        await this.database.query(
          "SELECT * FROM plugin_resource_external_jobs WHERE revoked_at IS NULL AND (status='queued' OR (status IN ('scanning','publishing') AND lease_until<=?)) ORDER BY id LIMIT 1",
          [now]
        )
      )[0];
      if (!row) return null;
      const id = String(row.id);
      return this.database.coordinate(`external-job:${id}`, async () => {
        const job = await this.get(id);
        if (
          !job ||
          job.revokedAt ||
          !(
            job.state.status === 'queued' ||
            (['scanning', 'publishing'].includes(job.state.status) &&
              (job.state.leaseUntil ?? Infinity) <= now)
          )
        )
          return null;
        job.state.generation++;
        job.state.attemptId = newEntityId();
        job.state.leaseUntil = now + EXTERNAL_SCAN_LEASE_MS;
        job.state.status = 'scanning';
        job.state.failure = null;
        const attempt: ExternalScanAttempt = {
          id: job.state.attemptId,
          jobId: id,
          generation: job.state.generation,
          startedAt: new Date(now).toISOString(),
          bindings: []
        };
        await this.database.write([
          {
            sql: 'INSERT INTO plugin_resource_external_attempts(id,job_id,generation,definition_json) VALUES(?,?,?,?)',
            params: [attempt.id, id, attempt.generation, JSON.stringify(attempt)]
          },
          {
            sql: 'UPDATE plugin_resource_external_jobs SET state_json=?,generation=?,status=?,lease_until=?,attempt_id=? WHERE id=?',
            params: [
              JSON.stringify(job.state),
              job.state.generation,
              job.state.status,
              job.state.leaseUntil,
              attempt.id,
              id
            ]
          }
        ]);
        return job;
      });
    });
  }
  /** What `work` commits takes effect only while `job` still holds its unexpired, unrevoked lease. */
  guard<T>(job: ExternalPublicationJob, work: () => Promise<T>): Promise<T> {
    const id = job.definition.id;
    return this.database.coordinate(`external-job:${id}`, async () => {
      let held = false;
      try {
        return await this.fence(
          [
            {
              sql: "SELECT id FROM plugin_resource_external_jobs WHERE id=? AND generation=? AND (attempt_id=? OR (attempt_id IS NULL AND CAST(? AS TEXT) IS NULL)) AND lease_until>? AND revoked_at IS NULL AND status IN ('awaiting-upload','scanning','publishing')",
              params: [
                id,
                job.state.generation,
                job.state.attemptId,
                job.state.attemptId,
                Date.now()
              ],
              expectRows: 1
            }
          ],
          () => {
            held = true;
            return work();
          }
        );
      } catch (error) {
        if (!held && expectationFailed(error)) throw new AppStoreError('app_store_operation_stale');
        throw error;
      }
    });
  }
  async renew(job: ExternalPublicationJob, now = Date.now()): Promise<boolean> {
    try {
      await this.change(job.definition.id, (current) => {
        this.assertFence(job, current, now);
        current.state.leaseUntil = now + EXTERNAL_SCAN_LEASE_MS;
      });
      return true;
    } catch {
      return false;
    }
  }
  assertFence(
    expected: ExternalPublicationJob,
    current: ExternalPublicationJob,
    now = Date.now()
  ): void {
    if (
      current.revokedAt ||
      current.state.generation !== expected.state.generation ||
      current.state.attemptId !== expected.state.attemptId ||
      (current.state.leaseUntil ?? 0) <= now ||
      !['awaiting-upload', 'scanning', 'publishing'].includes(current.state.status)
    )
      throw new AppStoreError('app_store_operation_stale');
  }
  async advance(
    job: ExternalPublicationJob,
    mutate: (state: ExternalJobState) => void
  ): Promise<ExternalPublicationJob> {
    return this.change(job.definition.id, (current) => {
      this.assertFence(job, current);
      mutate(current.state);
    });
  }
  async receipt(job: ExternalPublicationJob, receipt: ExternalScanReceipt): Promise<void> {
    await this.guard(job, () =>
      this.database.write([
        {
          sql: 'INSERT INTO plugin_resource_external_scan_receipts(attempt_id,job_id,receipt_json) VALUES(?,?,?)',
          params: [receipt.attemptId, job.definition.id, JSON.stringify(receipt)]
        }
      ])
    );
  }
  async scan(job: ExternalPublicationJob): Promise<ExternalScanReceipt | null> {
    if (!job.state.attemptId) return null;
    const row = (
      await this.database.query(
        'SELECT receipt_json FROM plugin_resource_external_scan_receipts WHERE attempt_id=? AND job_id=?',
        [job.state.attemptId, job.definition.id]
      )
    )[0];
    return row ? (JSON.parse(String(row.receipt_json)) as ExternalScanReceipt) : null;
  }
  async retained(fact: ArtifactReferenceFact): Promise<boolean> {
    return Boolean(
      (
        await this.database.query(
          `SELECT 1 FROM plugin_resource_external_uploads u JOIN plugin_resource_external_jobs j ON j.id=u.job_id LEFT JOIN plugin_resource_external_artifacts a ON a.upload_id=u.id WHERE (u.digest=? OR a.artifact_id=?) AND (a.upload_id IS NOT NULL OR j.status='awaiting-upload') LIMIT 1`,
          [fact.digest, fact.artifactId]
        )
      )[0]
    );
  }
  async authorization(id: string): Promise<unknown> {
    const job = await this.get(id);
    if (!job?.state.authorizationId) return null;
    const row = (
      await this.database.query(
        'SELECT proof_json FROM plugin_resource_external_authorizations WHERE job_id=? AND id=?',
        [id, job.state.authorizationId]
      )
    )[0];
    return row ? JSON.parse(String(row.proof_json)) : null;
  }
  async cleanupCandidates(after = ''): Promise<ExternalPublicationJob[]> {
    return (
      await this.database.query(
        "SELECT DISTINCT j.* FROM plugin_resource_external_jobs j JOIN plugin_resource_external_uploads u ON u.job_id=j.id LEFT JOIN plugin_resource_external_artifacts a ON a.upload_id=u.id WHERE a.upload_id IS NULL AND j.status<>'awaiting-upload' AND j.id>? ORDER BY j.id LIMIT 100",
        [after]
      )
    ).map(jobOf);
  }
  async mapping(
    owner: AppStoreOwner,
    key: string,
    revision?: string
  ): Promise<{ itemId: string; versionId: string | null } | null> {
    const row = (
      await this.database.query(
        `SELECT s.item_id,${revision ? 'r.version_id' : 'h.version_id'} FROM plugin_resource_source_items s JOIN plugin_resource_item_heads h ON h.item_id=s.item_id ${revision ? 'LEFT JOIN plugin_resource_source_revisions r ON r.item_id=s.item_id AND r.source_revision=?' : ''} WHERE s.owner_kind=? AND s.owner_id=? AND s.source_identity='external-upload-v1' AND s.source_key=?`,
        [...(revision ? [revision] : []), owner.kind, owner.id, key]
      )
    )[0];
    return row
      ? {
          itemId: String(row.item_id),
          versionId: row.version_id === null ? null : String(row.version_id)
        }
      : null;
  }
}

/** A SQLite host creates its resource schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteExternalPublicationStore(
  db: AppStoreDatabase & Required<Pick<AppStoreDatabase, 'withCommitGuard'>>
): Promise<ExternalPublicationStore> {
  await migratePluginResources(db);
  return new ExternalPublicationStore(sqliteEngine(db), sqliteCommitFence(db));
}
