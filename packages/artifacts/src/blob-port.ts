/**
 * Byte port. Keys are INTERNAL: content keys are content-addressed
 * (`objects/ab/cd/<hex>`), staging keys are `staging/<id>.part`. Implementations
 * must never let a caller-supplied path escape the root. `commit` is atomic
 * (rename) so interrupted uploads never appear as complete objects; staging
 * leftovers are garbage-collected via `listStaging`.
 */
/** Cancellation context for byte reads (E01 round-7). */
export interface ByteReadContext {
  /**
   * Aborting destroys the UNDERLYING byte source: a pending next() settles
   * promptly (never waits out a hung read), and no byte delivered after the
   * abort is consumed. The reader only LISTENS — it never aborts the caller's
   * signal (a read releasing itself must not fabricate a run cancel).
   */
  signal?: AbortSignal;
}

/**
 * E01 round-7 byte-reader contract. `next` pulls one chunk; after the open
 * signal aborts (or close() is called) it settles `{done: true}`. `close` is
 * the CONFIRMED release of the underlying read — it resolves only once the
 * byte source itself reports closure, is repeat-safe (further calls return the
 * same settlement), and REJECTS when the release itself fails: a release
 * failure is never reported as success.
 */
export interface ArtifactByteReader {
  next(): Promise<IteratorResult<Uint8Array>>;
  close(): Promise<void>;
}

export interface ArtifactBlobStore {
  /** Stream-write bytes and return their SHA-256 and length. A producer may
   * refill a yielded chunk as soon as the next chunk is requested. */
  putStaging(stagingId: string, content: AsyncIterable<Uint8Array>): Promise<StagingResult>;
  /** Atomically promote a staged upload to its content-addressed key. */
  commit(stagingId: string, digestHex: string): Promise<string>;
  /** Open a readable stream for a committed blob key. */
  openRead(blobKey: string): Promise<AsyncIterable<Uint8Array>>;
  /**
   * Open a CANCELLABLE, confirmably-releasable read for a committed blob key
   * (E01 round-7). Cancellation reaches the byte-IO owner: the fs
   * implementation destroys its stream, so a hung read cannot outlive the
   * signal, and close() confirms the release rather than assuming it.
   */
  openByteRead(blobKey: string, context?: ByteReadContext): Promise<ArtifactByteReader>;
  /** Delete a committed blob; missing keys are tolerated. */
  deleteBlob(blobKey: string): Promise<void>;
  /** Delete a staged upload; missing keys are tolerated. */
  discardStaging(stagingId: string): Promise<void>;
  /** List staging ids (interrupted uploads) for garbage collection. */
  listStaging(): Promise<string[]>;
  /** List committed blob keys (for orphan reconciliation). */
  listBlobs(): Promise<string[]>;
  scanStaging(): AsyncIterableIterator<string>;
  scanBlobs(): AsyncIterableIterator<string>;
  /**
   * Optional metadata-only presence probe for reconciliation. Absent means the
   * adapter cannot answer without opening bytes; callers then fall back to
   * openRead() and treat a failed open as absent.
   */
  blobInfo?(blobKey: string): Promise<{ sizeBytes: number } | null>;
  /**
   * Optional re-inspection of a staged upload (digest + size) without
   * committing it, so an interrupted upload whose bytes survived can be
   * completed by recovery instead of being discarded.
   */
  inspectStaging?(stagingId: string): Promise<StagingResult | null>;
}

export interface StagingResult {
  digestHex: string;
  sizeBytes: number;
}

export function blobKeyForDigest(digestHex: string, generation?: string): string {
  return `objects/${digestHex.slice(0, 2)}/${digestHex.slice(2, 4)}/${digestHex}${generation ? `.${generation}` : ''}`;
}

export function stagingKeyForId(id: string): string {
  return `staging/${id}.part`;
}
