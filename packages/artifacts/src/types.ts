/**
 * Artifacts domain records: the shared content-addressed byte store
 * contract for Document / Knowledge / plugin bundles / skill assets.
 * Metadata lives in Postgres; bytes live behind the BlobStore port
 * (filesystem adapter now, object storage adapter later — SDK stays in the
 * adapter). Server-side paths/keys NEVER leave this package.
 */

export type ArtifactStatus = 'uploading' | 'verifying' | 'available' | 'failed' | 'deleted';

export type ArtifactErrorCode =
  | 'artifact_not_found'
  | 'artifact_gone'
  | 'artifact_digest_mismatch'
  | 'artifact_invalid'
  | 'artifact_write_failed'
  | 'artifact_metadata_commit_failed';

export class ArtifactError extends Error {
  constructor(
    readonly code: ArtifactErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ArtifactError';
  }
}

export class ArtifactUploadCapacityError extends ArtifactError {
  constructor() {
    super('artifact_invalid', 'Artifact storage or upload capacity exceeded');
  }
}

export interface ArtifactRecord {
  id: string;
  tenantId: string;
  name: string;
  mediaType: string;
  /** Final byte count; 0 while uploading. */
  sizeBytes: number;
  /** sha256:<64 hex>; null until verification completes. */
  digest: string | null;
  status: ArtifactStatus;
  failureReason: string | null;
  /** Trusted guarded consumer imports must never be published by crash recovery. */
  recoveryPolicy?: 'retire-on-interruption';
  /** Trusted personal-file provenance, independent from publication recovery behavior. */
  personalSource?: 'personal-file-v1';
  /** Internal content key or sealed original-file reference. Never expose it to clients. */
  blobKey: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

/** Existing Document publication identity and explicit managed-import/handoff provenance only. */
export function isPersonalArtifactSource(
  record: ArtifactRecord,
  publicationKey: string | null
): boolean {
  return (
    record.personalSource === 'personal-file-v1' ||
    publicationKey?.startsWith(`document-host:${record.createdBy}:`) === true
  );
}
