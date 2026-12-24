export * from './types.js';
export type {
  ArtifactBlobStore,
  ArtifactByteReader,
  ByteReadContext,
  StagingResult
} from './blob.js';
export {
  FsBlobStore,
  InMemoryBlobStore,
  blobKeyForDigest,
  byteReaderFromStream,
  stagingKeyForId
} from './blob.js';
export { S3ArtifactBlobStore, type S3BlobStoreConfig } from './s3-blob.js';
export type { ArtifactMetaStore } from './store.js';
export { InMemoryArtifactMetaStore } from './memory.js';
export {
  SqlArtifactMetaStore,
  artifactHandoffStagingTable,
  artifactsTable,
  openSqliteArtifactMetaStore
} from './sql-store.js';
export { ArtifactService, type ArtifactLimits, type OriginalFileAccess } from './service.js';
// Stage A reference protection: retain/release lifecycle that keeps
// artifact bytes alive while Sessions/Runs still reference them.
export * from './references.js';
export {
  SqlArtifactReferenceIndex,
  legacyArtifactReferences,
  openSqliteArtifactReferenceIndex
} from './references-store.js';
// EC-05a material transfer (A03 §2A, A01 export wiring 2026-10-17): the
// requestKey-idempotent, digest-pinning transfer A05/delegation consumes.
// No name collides with the exports above (types are Material*-prefixed).
export * from './material.js';
export * from './material-resumable.js';

export { artifactHandoffSnapshot } from './handoff.js';

export { isPersonalArtifactSource } from './types.js';
