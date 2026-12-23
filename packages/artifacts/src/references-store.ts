import { sqliteEngine, type SqliteDriverPort, type StorageEngine } from '@keeco/storage/driver';
import type {
  ArtifactReferenceFact,
  ArtifactReferenceIndex,
  ArtifactReferenceRecord,
  ArtifactReferenceRetainer,
  ArtifactRetainInput
} from './references.js';

// These persisted references outlive their plugin. A failed lookup must stop collection.
export function legacyArtifactReferences(engine: StorageEngine): ArtifactReferenceRetainer {
  return {
    async retained({ artifactId, digest }) {
      const revisions = await engine.query(
        'SELECT 1 FROM office_template_revisions WHERE artifact_id=? OR digest=? LIMIT 1',
        [artifactId, digest]
      );
      if (revisions.rows.length) return true;
      const brands = await engine.query(
        'SELECT 1 FROM office_brand_kits WHERE logo_artifact_id=? OR logo_digest=? LIMIT 1',
        [artifactId, digest]
      );
      return brands.rows.length > 0;
    }
  };
}

/**
 * Durable reference declarations; the host supplies the engine.
 *
 * `retained()` matches digest and blob key across tenants on purpose: bytes
 * are content-addressed and physically shared, so one tenant's unlink must
 * never delete a blob that another tenant's record still resolves. Expired
 * declarations stop counting.
 */
export class SqlArtifactReferenceIndex implements ArtifactReferenceIndex {
  constructor(private readonly engine: StorageEngine) {}

  async retain(input: ArtifactRetainInput): Promise<void> {
    await this.engine.query(
      `INSERT INTO artifact_references
        (tenant_id,reference_id,owner,artifact_id,digest,blob_key,metadata,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT (tenant_id,reference_id) DO UPDATE SET
          owner=excluded.owner, artifact_id=excluded.artifact_id,
          digest=excluded.digest, blob_key=excluded.blob_key,
          metadata=excluded.metadata, expires_at=excluded.expires_at`,
      [
        input.tenantId,
        input.referenceId,
        input.owner,
        input.artifactId,
        input.digest,
        input.blobKey,
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
        (input.createdAt ?? new Date()).getTime(),
        input.expiresAt ? input.expiresAt.getTime() : null
      ]
    );
  }

  async release(tenantId: string, referenceId: string): Promise<boolean> {
    const { changes } = await this.engine.query(
      'DELETE FROM artifact_references WHERE tenant_id=? AND reference_id=?',
      [tenantId, referenceId]
    );
    return changes > 0;
  }

  async retained(fact: ArtifactReferenceFact): Promise<boolean> {
    const now = Date.now();
    const shared = await this.engine.query(
      `SELECT 1 AS held FROM artifact_references
        WHERE (expires_at IS NULL OR expires_at>?)
          AND (blob_key=? OR (CAST(? AS TEXT) IS NOT NULL AND digest=?))
        LIMIT 1`,
      [now, fact.blobKey, fact.digest, fact.digest]
    );
    if (shared.rows.length > 0) return true;
    // A tenant's own declaration by id alone: digest and blob key may be unknown while an upload resolves.
    const own = await this.engine.query(
      `SELECT 1 AS held FROM artifact_references
        WHERE tenant_id=? AND artifact_id=? AND (expires_at IS NULL OR expires_at>?)
        LIMIT 1`,
      [fact.tenantId, fact.artifactId, now]
    );
    return own.rows.length > 0;
  }

  async list(tenantId: string, artifactId: string): Promise<ArtifactReferenceRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT tenant_id,reference_id,owner,artifact_id,digest,blob_key,metadata,created_at,expires_at
        FROM artifact_references WHERE tenant_id=? AND artifact_id=? ORDER BY created_at,reference_id`,
      [tenantId, artifactId]
    );
    return rows.map((row) => ({
      tenantId: String(row['tenant_id']),
      referenceId: String(row['reference_id']),
      owner: String(row['owner']),
      artifactId: String(row['artifact_id']),
      digest: row['digest'] === null ? null : String(row['digest']),
      blobKey: row['blob_key'] === null ? null : String(row['blob_key']),
      ...(row['metadata'] === null
        ? {}
        : { metadata: JSON.parse(String(row['metadata'])) as Record<string, unknown> }),
      createdAt: new Date(Number(row['created_at'])),
      expiresAt: row['expires_at'] === null ? null : new Date(Number(row['expires_at']))
    }));
  }

  async sweepExpired(now: Date): Promise<number> {
    const { changes } = await this.engine.query(
      'DELETE FROM artifact_references WHERE expires_at IS NOT NULL AND expires_at<=?',
      [now.getTime()]
    );
    return changes;
  }
}

/** Only SQLite hosts keep reference declarations. */
export async function openSqliteArtifactReferenceIndex(
  database: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>
): Promise<SqlArtifactReferenceIndex> {
  await database.migrate('artifact-references', 1, [
    {
      sql: `CREATE TABLE IF NOT EXISTS artifact_references (
          tenant_id TEXT NOT NULL,
          reference_id TEXT NOT NULL,
          owner TEXT NOT NULL,
          artifact_id TEXT NOT NULL,
          digest TEXT,
          blob_key TEXT,
          metadata TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          PRIMARY KEY (tenant_id, reference_id))`
    },
    {
      sql: 'CREATE INDEX IF NOT EXISTS artifact_references_artifact ON artifact_references(tenant_id,artifact_id)'
    },
    {
      sql: 'CREATE INDEX IF NOT EXISTS artifact_references_digest ON artifact_references(digest)'
    },
    {
      sql: 'CREATE INDEX IF NOT EXISTS artifact_references_blob ON artifact_references(blob_key)'
    }
  ]);
  return new SqlArtifactReferenceIndex(sqliteEngine(database));
}
