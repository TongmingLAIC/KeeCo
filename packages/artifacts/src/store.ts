import type { ArtifactRecord } from './types.js';

/**
 * Metadata port. Rows are tenant-scoped everywhere; deletion is a tombstone
 * (status='deleted' + deleted_at), never a row removal — the audit trail of
 * what bytes existed outlives the bytes.
 */
export interface ArtifactMetaStore {
  readonly authorityHandoff?: import('./handoff.js').ArtifactHandoffMetadata;
  storageUsage(owner?: {
    tenantId: string;
    createdBy?: string;
  }): Promise<{ bytes: number; uploads: number }>;
  /** Serialize publication/deletion across every owner of this metadata store.
   * The scoped store uses the same connection; no transaction spans byte IO. */
  coordinate<T>(
    key: string,
    work: (store: ArtifactMetaStore) => Promise<T>,
    namespace?: 'artifact' | 'deployment'
  ): Promise<T>;
  listInterrupted(before: Date, limit: number): Promise<ArtifactRecord[]>;
  /** Internal dedupe only; never an authorization to expose another owner's record. */
  findLiveBlob(digest: string): Promise<string | null>;
  /** Insert; (tenant_id, idempotency_key) unique — conflict returns null. */
  insert(record: ArtifactRecord, idempotencyKey: string | null): Promise<ArtifactRecord | null>;
  get(tenantId: string, id: string): Promise<ArtifactRecord | null>;
  /** Batch tenant-scoped receipt read; ids without a row are simply absent. */
  getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]>;
  /** GC-only lookup by raw id (staging reconciliation spans tenants). */
  findById(id: string): Promise<ArtifactRecord | null>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null>;
  /** Internal reverse lookup for authoritative legacy publication aliases; never authorizes reads. */
  readPublicationKey(tenantId: string, id: string): Promise<string | null>;
  /**
   * The tenant's OWN live (available) record for a content digest — the
   * resource proof narrow read ports (E01 round-6 skills) resolve references
   * through. Content-addressed blobs dedupe physically ACROSS tenants; this
   * lookup stays tenant-scoped so each logical reference is authorized by its
   * own tenant's row, never by somebody else's bytes.
   */
  findLiveByDigest(tenantId: string, digest: string): Promise<ArtifactRecord | null>;
  /** Package imports use the durable standard: publication namespace. Filter
   * those assets before pagination for user-facing lists; direct reads and GC
   * continue to use the original records and references. */
  list(
    tenantId: string,
    options: { limit: number; status?: string; excludePackageAssets?: boolean }
  ): Promise<ArtifactRecord[]>;
  updateStatus(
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
    now: Date
  ): Promise<boolean>;
  /** Any row still holding this physical key, apart from the row releasing its own claim. */
  hasBlobClaim(blobKey: string, exceptId?: string): Promise<boolean>;
  /** Failed/tombstoned rows still holding a blob key, for cleanup sweeps. */
  listCollectable(limit: number): Promise<ArtifactRecord[]>;
  /**
   * Recovery scan across tenants, ordered by id. Optional so existing adapters
   * stay valid; absent means the service cannot verify available rows in bulk
   * and reports that capability as unavailable instead of guessing.
   */
  scanByStatus?(
    status: ArtifactRecord['status'],
    limit: number,
    afterId?: string
  ): Promise<ArtifactRecord[]>;
}
