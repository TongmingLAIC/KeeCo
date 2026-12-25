import { isPersonalArtifactSource } from './types.js';
import { artifactHandoffSnapshot, type ArtifactHandoffActor } from './handoff.js';
import { newEntityId } from '@keeco/ids';
import { createSha256Hasher, sha256BytesHex, sha256Hex } from '@keeco/contracts/sha256';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { ArtifactError, ArtifactUploadCapacityError } from './types.js';
import type { ArtifactRecord } from './types.js';
import type { ArtifactBlobStore, ArtifactByteReader } from './blob-port.js';
import type { ArtifactMetaStore } from './store.js';
import type { ArtifactReferenceFact, ArtifactReferenceRetainer } from './references.js';
import { blobKeyForDigest } from './blob-port.js';

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const newId = () => newEntityId();
const DIGEST_PREFIX = 'sha256:';
const digestPattern = /^sha256:[0-9a-f]{64}$/;
export interface OriginalFileAccess {
  read(
    record: ArtifactRecord,
    locator: string,
    signal?: AbortSignal,
    maxBytes?: number
  ): Promise<Uint8Array>;
  release?(record: ArtifactRecord, locator: string): Promise<void>;
}

function originalPrefix(digest: string) {
  const hex = digest.slice(DIGEST_PREFIX.length);
  return `originals/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.`;
}
function originalLocator(record: ArtifactRecord) {
  const prefix = record.digest && originalPrefix(record.digest);
  if (!prefix || !record.blobKey?.startsWith(prefix) || record.blobKey.length === prefix.length)
    throw new ArtifactError('artifact_invalid', 'Invalid original file reference');
  return record.blobKey.slice(prefix.length);
}
export interface ArtifactLimits {
  maxObjectBytes: number;
  maxStoredBytes: number;
  maxOwnerStoredBytes: number;
  maxUploads: number;
  maxOwnerUploads: number;
}
const DEFAULT_LIMITS: ArtifactLimits = {
  maxObjectBytes: 128 * 1024 * 1024,
  maxStoredBytes: 100 * 1024 ** 3,
  maxOwnerStoredBytes: 10 * 1024 ** 3,
  maxUploads: 32,
  maxOwnerUploads: 4
};

/**
 * Artifact service: single-shot streaming upload with idempotent
 * replay, digest verification, atomic commit, and the compensating cleanups
 * the acceptance list demands — bytes committed while metadata fails are
 * removed; failed/deleted rows release their blob once refcount hits zero;
 * staging remnants of interrupted uploads are sweepable.
 */
export class ArtifactService {
  private stagingScan: AsyncIterableIterator<string> | undefined;
  private blobScan: AsyncIterableIterator<string> | undefined;
  private collecting:
    Promise<{ stagingDiscarded: number; blobsDeleted: number; rowsReleased: number }> | undefined;
  constructor(
    private readonly meta: ArtifactMetaStore,
    private readonly blobs: ArtifactBlobStore,
    private readonly now: () => Date = () => new Date(),
    private readonly limits: ArtifactLimits = DEFAULT_LIMITS,
    /**
     * Reference protection: consulted before ANY destructive byte step.
     * Absent means only artifact-row refcounts protect bytes, which is correct
     * for a deployment where no other domain pins artifact versions.
     */
    private readonly references?: ArtifactReferenceRetainer,
    private readonly originals?: OriginalFileAccess
  ) {}

  /** Share the startup lock connection for all metadata access while retaining deployment code. */
  withPublicationLock<T>(
    key: string,
    work: (artifacts: Pick<ArtifactService, 'put' | 'open' | 'findLiveByDigest'>) => Promise<T>
  ): Promise<T> {
    return this.meta.coordinate(
      key,
      (store) =>
        work(
          new ArtifactService(
            store,
            this.blobs,
            this.now,
            this.limits,
            this.references,
            this.originals
          )
        ),
      'deployment'
    );
  }

  /** Uses the original publication/byte owners; activation is committed by the shared handoff transaction. */
  get authorityHandoff() {
    const metadata = this.meta.authorityHandoff;
    if (!metadata) return undefined;
    return {
      bindAccess: metadata.bindAccess,
      coordinate: <T>(actor: ArtifactHandoffActor, id: string, work: () => Promise<T>) =>
        this.meta.coordinate(`record:${id}`, () => work()),
      assertVacant: (_actor: ArtifactHandoffActor, id: string) => metadata.assertVacant(id),
      snapshot: async (actor: ArtifactHandoffActor, id: string, expectedDigest?: string) => {
        const { record, stream } = await this.open(actor.tenantId, id);
        if (record.createdBy !== actor.userId)
          throw new ArtifactError('artifact_not_found', 'Artifact unavailable');
        if ((record.sizeBytes * 4) / 3 > 32 * 1024 * 1024 - 4096)
          throw new ArtifactError(
            'artifact_invalid',
            'Artifact handoff snapshot exceeds material limit'
          );
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > record.sizeBytes)
            throw new ArtifactError('artifact_digest_mismatch', 'Artifact size differs');
          chunks.push(new Uint8Array(chunk));
        }
        const fields = {
          id,
          name: record.name,
          mediaType: record.mediaType,
          sizeBytes: record.sizeBytes,
          digest: record.digest,
          createdAt: record.createdAt.toISOString(),
          updatedAt: record.updatedAt.toISOString(),
          content: encodeBase64Text(concatBytes(chunks))
        };
        const personalSource = isPersonalArtifactSource(
          record,
          await this.meta.readPublicationKey(actor.tenantId, id)
        )
          ? 'personal-file-v1'
          : null;
        let snapshot = JSON.stringify({ version: 2, personalSource, ...fields });
        if (expectedDigest && `sha256:${sha256Hex(snapshot)}` !== expectedDigest) {
          // A frozen v1 manifest retains its exact original bytes and authority epoch.
          const legacy = JSON.stringify({ version: 1, ...fields });
          if (`sha256:${sha256Hex(legacy)}` === expectedDigest) snapshot = legacy;
        }
        artifactHandoffSnapshot(id, snapshot);
        return snapshot;
      },
      stage: async (
        actor: ArtifactHandoffActor,
        id: string,
        transferId: string,
        snapshot: string
      ) => {
        const { data, bytes } = artifactHandoffSnapshot(id, snapshot);
        const digest = sha256Hex(snapshot);
        const content = async function* () {
          yield bytes;
        };
        const prepared = await this.resumeMaterial({
          tenantId: actor.tenantId,
          createdBy: actor.userId,
          name: data.name,
          mediaType: data.mediaType,
          expectedDigest: data.digest,
          content: content(),
          idempotencyKey: `authority-handoff:${transferId}:${digest}`
        });
        await metadata.stage(
          actor,
          id,
          transferId,
          digest,
          {
            ...prepared.record,
            ...(data.version === 2 && data.personalSource
              ? { personalSource: data.personalSource }
              : {}),
            id,
            createdAt: new Date(data.createdAt),
            updatedAt: new Date(data.updatedAt)
          },
          prepared.record.id
        );
        return digest;
      },
      activation: metadata.activation,
      discard: metadata.discard
    };
  }

  get maxObjectBytes() {
    return this.limits.maxObjectBytes;
  }

  async referenceOriginal(input: {
    tenantId: string;
    createdBy: string;
    name: string;
    mediaType: string;
    content: Uint8Array;
    seal: (record: ArtifactRecord) => Promise<string>;
  }): Promise<ArtifactRecord> {
    const { tenantId, createdBy, content } = input;
    const name = input.name.trim(),
      mediaType = input.mediaType.trim();
    if (
      !this.originals ||
      !tenantId.trim() ||
      !createdBy.trim() ||
      !name ||
      name.length > 500 ||
      !mediaType ||
      mediaType.length > 200 ||
      content.length > this.limits.maxObjectBytes
    )
      throw new ArtifactError('artifact_invalid', 'Invalid original file');
    const now = this.now();
    const digest = DIGEST_PREFIX + sha256BytesHex(content);
    const record: ArtifactRecord = {
      id: newId(),
      tenantId,
      createdBy,
      name,
      mediaType,
      sizeBytes: content.length,
      digest,
      blobKey: null,
      status: 'available',
      failureReason: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    const locator = await input.seal({ ...record });
    if (!locator)
      throw new ArtifactError('artifact_invalid', 'Missing original file authorization');
    record.blobKey = originalPrefix(digest) + locator;
    try {
      const inserted = await this.meta.insert(record, null);
      if (!inserted)
        throw new ArtifactError('artifact_metadata_commit_failed', 'File reference unavailable');
      return inserted;
    } catch (error) {
      // A lost acknowledgement does not prove that the record failed to commit.
      if (
        this.originals.release &&
        (await this.meta.get(tenantId, record.id).catch(() => undefined)) === null
      )
        await this.originals.release(record, locator);
      throw error;
    }
  }

  private async readOriginal(record: ArtifactRecord, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.originals)
      throw new ArtifactError('artifact_gone', 'Original file access unavailable');
    const bytes = await this.originals.read(
      record,
      originalLocator(record),
      signal,
      this.limits.maxObjectBytes
    );
    signal?.throwIfAborted();
    if (bytes.byteLength > this.limits.maxObjectBytes)
      throw new ArtifactError('artifact_invalid', '文件超过本机可处理的大小。');
    // The persisted facts authenticate the grant. A read describes the bytes just opened.
    return {
      bytes,
      record: {
        ...record,
        sizeBytes: bytes.byteLength,
        digest: DIGEST_PREFIX + sha256BytesHex(bytes)
      }
    };
  }

  async currentRecord(tenantId: string, id: string): Promise<ArtifactRecord> {
    const { record, blobKey } = await this.readableRecord(tenantId, id);
    return blobKey.startsWith('originals/') ? (await this.readOriginal(record)).record : record;
  }

  async put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey?: string;
    expectedDigest?: string;
    recoveryPolicy?: 'retire-on-interruption';
    personalSource?: 'personal-file-v1';
  }): Promise<{ record: ArtifactRecord; replayed: boolean }> {
    const name = input.name.trim();
    const mediaType = input.mediaType.trim();
    if (
      input.tenantId.trim() === '' ||
      input.createdBy.trim() === '' ||
      name === '' ||
      name.length > 500 ||
      mediaType === '' ||
      mediaType.length > 200
    ) {
      throw new ArtifactError('artifact_invalid', 'artifact identity fields are invalid');
    }
    if (input.expectedDigest !== undefined && !digestPattern.test(input.expectedDigest.trim())) {
      throw new ArtifactError('artifact_invalid', 'expectedDigest must be sha256:<hex>');
    }

    const idempotencyKey = input.idempotencyKey?.trim() || null;
    let record: ArtifactRecord;
    if (idempotencyKey !== null) {
      const existing = await this.meta.findByIdempotencyKey(input.tenantId, idempotencyKey);
      if (existing) {
        if (existing.status === 'available') return { record: existing, replayed: true };
        // A retry must never discard a concurrent owner's ACTIVE upload. A
        // record no pass could still consider live — retired 'failed', or
        // untouched past the same bound the GC/reconcile passes use — has no
        // owner; the same durable writer retrying proven-identical content
        // reclaims it instead of being refused forever.
        record =
          (await this.reclaimStalled(existing, input, name, mediaType)) ??
          (() => {
            throw new ArtifactError(
              'artifact_invalid',
              'Upload is in progress or retired; use its receipt or a new idempotency key'
            );
          })();
      } else {
        record = await this.insertFresh(input, name, mediaType, idempotencyKey);
      }
    } else {
      record = await this.insertFresh(input, name, mediaType, null);
    }

    return this.write(record, input);
  }

  /**
   * Crash-recovery takeover of a blocked idempotent upload. Eligible only when
   * the SAME writer retries the SAME content (identity fields plus the
   * expected digest; a null recorded digest is an upload that never reached
   * verification) against a record that is provably not live: already retired
   * 'failed', or 'uploading'/'verifying' untouched past the 15-minute bound
   * shared with collectGarbage/reconcile. The takeover mirrors
   * resumeMaterial's reclaim (staging discard, admission check, reset to
   * uploading) on the SAME record identity, so the retry converges on the
   * original row instead of leaking a new one. Any mismatch keeps the
   * original refusal.
   */
  private async reclaimStalled(
    existing: ArtifactRecord,
    input: Parameters<ArtifactService['put']>[0],
    name: string,
    mediaType: string
  ): Promise<ArtifactRecord | null> {
    const identityMatches =
      existing.recoveryPolicy !== 'retire-on-interruption' &&
      existing.createdBy === input.createdBy &&
      existing.name === name &&
      existing.mediaType === mediaType &&
      input.expectedDigest !== undefined &&
      (existing.digest === null || existing.digest === input.expectedDigest.trim());
    if (!identityMatches) return null;
    const before = new Date(this.now().getTime() - 15 * 60_000);
    const stalled = (record: ArtifactRecord) =>
      record.status === 'failed' || record.updatedAt < before;
    if (!stalled(existing)) return null;
    return this.meta.coordinate(`record:${existing.id}`, async (store) => {
      const live = await store.findById(existing.id);
      if (
        !live ||
        live.id !== existing.id ||
        live.status === 'available' ||
        live.status === 'deleted' ||
        live.recoveryPolicy === 'retire-on-interruption' ||
        live.createdBy !== input.createdBy ||
        live.name !== name ||
        live.mediaType !== mediaType ||
        (live.digest !== null &&
          (input.expectedDigest === undefined || live.digest !== input.expectedDigest.trim())) ||
        !stalled(live)
      )
        return null;
      await this.blobs.discardStaging(live.id);
      await store.coordinate('storage-admission', async (locked) => {
        if (live.status === 'failed')
          for (const [owner, capacity, slots] of [
            [undefined, this.limits.maxStoredBytes, this.limits.maxUploads],
            [
              { tenantId: live.tenantId, createdBy: live.createdBy },
              this.limits.maxOwnerStoredBytes,
              this.limits.maxOwnerUploads
            ]
          ] as const) {
            const usage = await locked.storageUsage(owner);
            if (
              usage.uploads >= slots ||
              usage.bytes + (usage.uploads + 1) * this.limits.maxObjectBytes > capacity
            )
              throw new ArtifactUploadCapacityError();
          }
        if (
          !(await locked.updateStatus(
            live.tenantId,
            live.id,
            { status: 'uploading', failureReason: null, digest: null, sizeBytes: 0, blobKey: null },
            this.now()
          ))
        )
          throw new ArtifactError(
            'artifact_metadata_commit_failed',
            'Stalled upload could not be reclaimed'
          );
      });
      return live;
    });
  }

  /** Explicit trusted-owner retry of a proven retired publication, never an unknown writer. */
  async retryRetiredPublication(input: Parameters<ArtifactService['put']>[0]) {
    const key = input.idempotencyKey?.trim();
    if (!key)
      throw new ArtifactError('artifact_invalid', 'Publication retry requires its original key');
    const found = await this.meta.findByIdempotencyKey(input.tenantId, key);
    if (!found) return this.put(input);
    const claimed = await this.meta.coordinate(`record:${found.id}`, async (store) => {
      const record = await store.findByIdempotencyKey(input.tenantId, key);
      if (
        !record ||
        record.id !== found.id ||
        record.createdBy !== input.createdBy ||
        record.name !== input.name.trim() ||
        record.mediaType !== input.mediaType.trim() ||
        !input.expectedDigest ||
        record.digest !== input.expectedDigest ||
        record.recoveryPolicy !== 'retire-on-interruption' ||
        input.recoveryPolicy !== 'retire-on-interruption'
      )
        throw new ArtifactError('artifact_invalid', 'Publication retry identity conflict');
      if (record.status === 'available') return { record, replayed: true as const };
      if (
        record.status !== 'failed' ||
        !['guarded_import_interrupted', 'publication_failed'].includes(record.failureReason ?? '')
      )
        throw new ArtifactError('artifact_invalid', 'Publication is not proven retired');
      await store.coordinate('storage-admission', async (locked) => {
        for (const [owner, capacity, slots] of [
          [undefined, this.limits.maxStoredBytes, this.limits.maxUploads],
          [
            { tenantId: record.tenantId, createdBy: record.createdBy },
            this.limits.maxOwnerStoredBytes,
            this.limits.maxOwnerUploads
          ]
        ] as const) {
          const usage = await locked.storageUsage(owner);
          if (
            usage.uploads >= slots ||
            usage.bytes + (usage.uploads + 1) * this.limits.maxObjectBytes > capacity
          )
            throw new ArtifactUploadCapacityError();
        }
        // Preserve the original digest and byte reference throughout this retry.
        if (
          !(await locked.updateStatus(
            record.tenantId,
            record.id,
            { status: 'uploading', failureReason: null },
            this.now()
          ))
        )
          throw new ArtifactError(
            'artifact_metadata_commit_failed',
            'Publication retry could not be claimed'
          );
      });
      return { record, replayed: false as const };
    });
    return claimed.replayed ? claimed : this.write(claimed.record, input);
  }

  /** Called only by the serialized durable material owner after recovering its transfer.
   * Keeps the original artifact identity/key; ordinary uploads cannot take over another writer. */
  async resumeMaterial(input: Parameters<ArtifactService['put']>[0]) {
    const key = input.idempotencyKey?.trim();
    const record = key ? await this.meta.findByIdempotencyKey(input.tenantId, key) : null;
    if (!record) return this.put(input);
    const name = input.name.trim();
    const mediaType = input.mediaType.trim();
    const expectedDigest = input.expectedDigest?.trim();
    const matchesIdentity = (candidate: ArtifactRecord) =>
      candidate.recoveryPolicy !== 'retire-on-interruption' &&
      candidate.createdBy === input.createdBy &&
      candidate.name === name &&
      candidate.mediaType === mediaType &&
      Boolean(expectedDigest) &&
      (candidate.digest === null || candidate.digest === expectedDigest) &&
      candidate.status !== 'deleted';
    if (!matchesIdentity(record))
      throw new ArtifactError('artifact_invalid', 'Material publication identity conflict');
    if (record.status === 'available') return { record, replayed: true };
    const claimed = await this.meta.coordinate(`record:${record.id}`, async (store) => {
      const live = await store.findByIdempotencyKey(input.tenantId, key!);
      if (!live || live.id !== record.id || !matchesIdentity(live))
        throw new ArtifactError('artifact_invalid', 'Material publication identity conflict');
      if (live.status === 'available') return { record: live, replayed: true as const };
      await this.blobs.discardStaging(live.id);
      await store.coordinate('storage-admission', async (locked) => {
        if (live.status === 'failed')
          for (const [owner, capacity, slots] of [
            [undefined, this.limits.maxStoredBytes, this.limits.maxUploads],
            [
              { tenantId: live.tenantId, createdBy: live.createdBy },
              this.limits.maxOwnerStoredBytes,
              this.limits.maxOwnerUploads
            ]
          ] as const) {
            const usage = await locked.storageUsage(owner);
            if (
              usage.uploads >= slots ||
              usage.bytes + (usage.uploads + 1) * this.limits.maxObjectBytes > capacity
            )
              throw new ArtifactUploadCapacityError();
          }
        if (
          !(await locked.updateStatus(
            live.tenantId,
            live.id,
            { status: 'uploading', failureReason: null, digest: null, sizeBytes: 0, blobKey: null },
            this.now()
          ))
        )
          throw new ArtifactError(
            'artifact_metadata_commit_failed',
            'Material publication could not be claimed'
          );
      });
      return { record: live, replayed: false as const };
    });
    return claimed.replayed ? claimed : this.write(claimed.record, input);
  }

  private async write(
    record: ArtifactRecord,
    input: Parameters<ArtifactService['put']>[0]
  ): Promise<{ record: ArtifactRecord; replayed: boolean }> {
    let staged;
    try {
      staged = await this.blobs.putStaging(
        record.id,
        boundedUpload(input.content, this.limits.maxObjectBytes)
      );
    } catch (error) {
      // Retain the upload reservation if physical cleanup is unconfirmed.
      // The expiry worker retries that cleanup before releasing admission.
      await this.fail(record, 'write_failed', 'Upload failed; staging cleanup remains unconfirmed');
      throw new ArtifactError(
        'artifact_write_failed',
        error instanceof Error ? error.message : 'byte write failed'
      );
    }
    const digest = `${DIGEST_PREFIX}${staged.digestHex}`;
    if (input.expectedDigest !== undefined && input.expectedDigest.trim() !== digest) {
      await this.fail(record, 'digest_mismatch');
      throw new ArtifactError(
        'artifact_digest_mismatch',
        `expected ${input.expectedDigest.trim()}, got ${digest}`
      );
    }

    return this.meta.coordinate(`record:${record.id}`, (store) =>
      store.coordinate(`blob:${staged.digestHex}`, async (locked) => {
        const current = await locked.get(record.tenantId, record.id);
        if (current?.status !== 'uploading') {
          await this.blobs.discardStaging(record.id);
          throw new ArtifactError('artifact_gone', 'Upload ownership has ended');
        }
        // The verified staging file can be published even if a candidate cannot be probed.
        const existing = await this.findPresentBlob(locked, digest, (key) =>
          this.blobPresent(key).catch(() => false)
        );
        // New physical generations are never reused after their last reference
        // disappears. A delayed GC from a lost connection cannot delete a new upload.
        const blobKey = existing ?? blobKeyForDigest(staged.digestHex, record.id);
        if (
          !(await locked.updateStatus(
            record.tenantId,
            record.id,
            { status: 'verifying', digest, sizeBytes: staged.sizeBytes, blobKey },
            this.now()
          ))
        )
          throw new ArtifactError(
            'artifact_metadata_commit_failed',
            'Upload intent could not be recorded'
          );
        try {
          if (existing) await this.blobs.discardStaging(record.id);
          else await this.blobs.commit(record.id, staged.digestHex);
          if (
            !(await locked.updateStatus(
              record.tenantId,
              record.id,
              { status: 'available', failureReason: null },
              this.now()
            ))
          )
            throw new ArtifactError(
              'artifact_metadata_commit_failed',
              'Upload publication could not be recorded'
            );
        } catch (error) {
          // No physical deletion here: another record may reference these bytes.
          // A failed metadata write retains the intent for conservative recovery.
          await locked
            .updateStatus(
              record.tenantId,
              record.id,
              { status: 'failed', failureReason: 'publication_failed' },
              this.now()
            )
            .catch(() => {});
          throw error;
        }
        const published = await locked.get(record.tenantId, record.id);
        if (!published || published.status !== 'available')
          throw new ArtifactError(
            'artifact_metadata_commit_failed',
            'Publication receipt is unavailable'
          );
        return { record: published, replayed: false };
      })
    );
  }

  /** Open a readable byte stream; only 'available' artifacts are readable. */
  async open(
    tenantId: string,
    id: string
  ): Promise<{ record: ArtifactRecord; stream: AsyncIterable<Uint8Array> }> {
    const { record, blobKey } = await this.readableRecord(tenantId, id);
    if (blobKey.startsWith('originals/')) {
      const { bytes, record: current } = await this.readOriginal(record);
      return {
        record: current,
        stream: (async function* () {
          yield bytes;
        })()
      };
    }
    const stream = await this.blobs.openRead(blobKey);
    return { record, stream };
  }

  /**
   * E01 round-7 — cancellable byte read with a CONFIRMED release contract.
   * Identical tenant/status gating to open(), but the bytes come back as a
   * byte READER: cancelling the signal interrupts the read at the byte-IO
   * owner (a pending pull settles promptly; late bytes are never delivered),
   * and close() confirms the underlying release instead of assuming it.
   */
  async openReader(
    tenantId: string,
    id: string,
    context: { signal?: AbortSignal } = {}
  ): Promise<{ record: ArtifactRecord; reader: ArtifactByteReader }> {
    const { record, blobKey } = await this.readableRecord(tenantId, id);
    if (blobKey.startsWith('originals/')) {
      const opened = await this.readOriginal(record, context.signal);
      let bytes: Uint8Array | undefined = opened.bytes;
      let offset = 0;
      return {
        record: opened.record,
        reader: {
          async next() {
            if (!bytes || offset === bytes.byteLength || context.signal?.aborted) {
              bytes = undefined;
              return { done: true, value: undefined };
            }
            const value = bytes.subarray(offset, offset + 64 * 1024);
            offset += value.byteLength;
            return { done: false, value };
          },
          async close() {
            bytes = undefined;
          }
        }
      };
    }
    const reader = await this.blobs.openByteRead(blobKey, context);
    return { record, reader };
  }

  private async readableRecord(
    tenantId: string,
    id: string
  ): Promise<{ record: ArtifactRecord; blobKey: string }> {
    const record = await this.meta.get(tenantId, id);
    if (!record) throw new ArtifactError('artifact_not_found', 'artifact not found');
    if (record.status === 'deleted') {
      throw new ArtifactError('artifact_gone', 'artifact was deleted');
    }
    const blobKey = record.blobKey;
    if (record.status !== 'available' || blobKey === null) {
      throw new ArtifactError('artifact_invalid', `artifact is ${record.status}, not readable`);
    }
    return { record, blobKey };
  }

  /**
   * Tombstone the record immediately. A retained record keeps its blob key
   * for a later sweep. Other records sharing the bytes keep their own keys.
   */
  async remove(tenantId: string, id: string): Promise<ArtifactRecord> {
    return this.meta.coordinate(`record:${id}`, async (store) => {
      const record = await store.get(tenantId, id);
      if (!record) throw new ArtifactError('artifact_not_found', 'artifact not found');
      const now = this.now();
      await store.updateStatus(tenantId, id, { status: 'deleted', deletedAt: now }, now);
      if (record.blobKey !== null)
        await this.releaseBlobClaim(record.blobKey, store, { ...record, status: 'deleted' });
      const updated = await store.get(tenantId, id);
      return updated ?? { ...record, status: 'deleted', deletedAt: now };
    });
  }

  /** A draft grant is self-contained. Its host must fence new consumers at the metadata write. */
  async removeUnreferencedOriginal(
    actor: { tenantId: string; userId: string },
    id: string,
    commit: (revoke: () => Promise<boolean>) => Promise<boolean>
  ): Promise<boolean> {
    const { tenantId, userId } = actor;
    return this.meta.coordinate(`record:${id}`, async (store) => {
      const record = await store.get(tenantId, id);
      if (
        !this.originals ||
        this.originals.release ||
        !record ||
        record.createdBy !== userId ||
        record.status !== 'available' ||
        !record.blobKey?.startsWith('originals/') ||
        record.personalSource ||
        (await store.readPublicationKey(tenantId, id)) !== null
      )
        throw new ArtifactError('artifact_not_found', 'Artifact not found');
      originalLocator(record);
      if (
        !this.references ||
        (await this.references.retained({
          tenantId,
          artifactId: id,
          digest: record.digest,
          blobKey: record.blobKey
        }))
      )
        return false;
      const now = this.now();
      return commit(() =>
        store.updateStatus(tenantId, id, { status: 'deleted', deletedAt: now, blobKey: null }, now)
      );
    });
  }

  /** Retire only an unpublished material; an available receipt survives deadline cleanup. */
  async retireMaterial(tenantId: string, key: string): Promise<ArtifactRecord | null> {
    const initial = await this.meta.findByIdempotencyKey(tenantId, key);
    if (!initial) return null;
    return this.meta.coordinate(`record:${initial.id}`, async (store) => {
      const r = await store.get(tenantId, initial.id);
      if (!r || r.status === 'available') return r;
      await this.blobs.discardStaging(r.id);
      await store.updateStatus(
        tenantId,
        r.id,
        { status: 'deleted', deletedAt: this.now() },
        this.now()
      );
      if (r.blobKey) await this.releaseBlobClaim(r.blobKey, store, { ...r, status: 'deleted' });
      return store.get(tenantId, r.id);
    });
  }

  async get(tenantId: string, id: string): Promise<ArtifactRecord> {
    const record = await this.meta.get(tenantId, id);
    if (!record) throw new ArtifactError('artifact_not_found', 'artifact not found');
    return record;
  }

  /** Batch receipt read for callers validating many bound assets at once. */
  getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]> {
    return this.meta.getMany(tenantId, ids);
  }

  /**
   * The tenant's OWN live record for a content digest: the
   * resource proof a narrow read port resolves a logical reference through.
   * Blob keys are content-addressed and physically deduped ACROSS tenants;
   * this lookup stays tenant-scoped, so authorizing a read here authorizes it
   * by the referencing tenant's row — never by another tenant's identical
   * bytes.
   */
  findLiveByDigest(tenantId: string, digest: string): Promise<ArtifactRecord | null> {
    return this.meta.findLiveByDigest(tenantId, digest);
  }

  /**
   * Receipt lookup for a single material submission (EC-05a). The idempotency
   * key IS the receipt identity: a retried submission resolves to the same
   * record or to nothing, never to a second upload.
   */
  findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null> {
    return this.meta.findByIdempotencyKey(tenantId, key);
  }

  list(
    tenantId: string,
    options: { limit?: number; status?: string; excludePackageAssets?: boolean } = {}
  ) {
    return this.meta.list(tenantId, {
      limit: Math.min(Math.max(options.limit ?? 50, 1), 200),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.excludePackageAssets ? { excludePackageAssets: true } : {})
    });
  }

  /**
   * Garbage sweep: staging remnants of interrupted uploads (no live
   * 'uploading' row), orphaned blobs (refcount zero), and collectable rows
   * still pinning a blob key. Idempotent; safe to run repeatedly.
   */
  async collectGarbage(options: { limit?: number } = {}) {
    if (this.collecting) return this.collecting;
    const pass = this.collectGarbagePass(options);
    this.collecting = pass;
    try {
      return await pass;
    } finally {
      this.collecting = undefined;
    }
  }
  async close(): Promise<void> {
    await this.collecting?.catch(() => {});
    await this.stagingScan?.return?.();
    await this.blobScan?.return?.();
    this.stagingScan = this.blobScan = undefined;
  }
  private async collectGarbagePass(options: { limit?: number } = {}): Promise<{
    stagingDiscarded: number;
    blobsDeleted: number;
    rowsReleased: number;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    let stagingDiscarded = 0;
    let blobsDeleted = 0;
    let rowsReleased = 0;

    // Uploads are bounded to five minutes. Retire only beyond a conservative
    // fifteen-minute grace period, under the same publication lock.
    const before = new Date(this.now().getTime() - 15 * 60_000);
    for (const row of await this.meta.listInterrupted(before, limit)) {
      await this.meta.coordinate(`record:${row.id}`, async (store) => {
        const live = await store.findById(row.id);
        if (!live || !['uploading', 'verifying'].includes(live.status) || live.updatedAt >= before)
          return;
        await this.blobs.discardStaging(row.id);
        await store.updateStatus(
          row.tenantId,
          row.id,
          { status: 'failed', failureReason: 'upload_expired' },
          this.now()
        );
      });
    }

    const until = Date.now() + 5000;
    this.stagingScan ??= this.blobs.scanStaging();
    for (let scanned = 0; scanned < limit && Date.now() < until; scanned++) {
      const next = await this.stagingScan.next();
      if (next.done) {
        this.stagingScan = undefined;
        break;
      }
      const stagingId = next.value;
      await this.meta.coordinate(`record:${stagingId}`, async (store) => {
        const owner = await store.findById(stagingId);
        if (!owner || (owner.status !== 'uploading' && owner.status !== 'verifying')) {
          await this.blobs.discardStaging(stagingId);
          stagingDiscarded += 1;
        }
      });
    }

    for (const row of await this.meta.listCollectable(limit)) {
      // The scan is only a candidate list. A retired publication can be retried
      // under the same identity, so collection must share its record→blob order.
      await this.meta.coordinate(`record:${row.id}`, async (store) => {
        const live = await store.findById(row.id);
        if (
          !live ||
          (live.status !== 'failed' && live.status !== 'deleted') ||
          live.blobKey === null
        )
          return;
        if (await this.releaseBlobClaim(live.blobKey, store, live)) rowsReleased += 1;
      });
    }

    this.blobScan ??= this.blobs.scanBlobs();
    for (let scanned = 0; scanned < limit && Date.now() < until; scanned++) {
      const next = await this.blobScan.next();
      if (next.done) {
        this.blobScan = undefined;
        break;
      }
      const blobKey = next.value;
      if (await this.releaseBlobClaim(blobKey)) blobsDeleted += 1;
    }
    return { stagingDiscarded, blobsDeleted, rowsReleased };
  }

  /**
   * Byte/metadata failure recovery. Bounded and repeat-safe:
   *
   * - `verifying` rows (the commit was recorded, publication was not) whose
   *   blob is present are published; if the blob is gone but the staged bytes
   *   survived and still hash to the recorded digest, they are committed and
   *   published instead of discarded;
   * - everything else that cannot be proven is retired as `failed` with the
   *   real reason, never silently left advertised;
   * - `available` rows whose blob disappeared are repointed to a surviving
   *   live copy of the same digest (content addressing makes this a repair,
   *   not a copy) or retired as `bytes_missing`;
   * - with `verifyDigest`, available bytes are re-hashed; a mismatch uses the
   *   same repair rule.
   */
  async reconcile(
    options: {
      limit?: number;
      verifyDigest?: boolean;
      /** Keep the published blob key if its storage may be temporarily unavailable. */
      preserveMissingPublishedBytes?: boolean;
    } = {}
  ): Promise<{
    promoted: number;
    repointed: number;
    failed: number;
    verified: number;
    unsupported: boolean;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const before = new Date(this.now().getTime() - 15 * 60_000);
    let promoted = 0;
    let repointed = 0;
    let failed = 0;
    let verified = 0;
    const unsupported = false;

    for (const row of await this.meta.listInterrupted(before, limit)) {
      await this.meta.coordinate(`record:${row.id}`, async (store) => {
        const live = await store.findById(row.id);
        if (!live || live.status !== 'verifying' || live.updatedAt >= before) return;
        if (live.recoveryPolicy === 'retire-on-interruption') {
          await store.updateStatus(
            live.tenantId,
            live.id,
            { status: 'failed', failureReason: 'guarded_import_interrupted' },
            this.now()
          );
          await this.blobs.discardStaging(live.id);
          failed += 1;
          return;
        }
        const digest =
          live.digest ??
          (live.blobKey ? `sha256:${live.blobKey.split('/')[3]?.split('.')[0]}` : null);
        if (!digest || !digestPattern.test(digest)) {
          await store.updateStatus(
            live.tenantId,
            live.id,
            { status: 'failed', failureReason: 'digest_missing' },
            this.now()
          );
          failed += 1;
          return;
        }
        const digestHex = digest.slice(DIGEST_PREFIX.length);
        if (live.blobKey && (await this.blobPresent(live.blobKey))) {
          if (
            await store.updateStatus(
              live.tenantId,
              live.id,
              { status: 'available', failureReason: null },
              this.now()
            )
          )
            promoted += 1;
          return;
        }
        const staged = (await this.blobs.inspectStaging?.(live.id)) ?? null;
        if (staged && staged.digestHex === digestHex) {
          await store.coordinate(`blob:${digestHex}`, async (locked) => {
            // The intended generation is gone. Give the verified staging file
            // its own durable claim before promotion, including across another crash.
            const blobKey = blobKeyForDigest(digestHex, live.id);
            if (
              !(await locked.updateStatus(
                live.tenantId,
                live.id,
                {
                  status: 'verifying',
                  digest,
                  sizeBytes: staged.sizeBytes,
                  blobKey
                },
                this.now()
              ))
            )
              return;
            try {
              await this.blobs.commit(live.id, digestHex);
            } catch {
              // A lost commit response can leave bytes in either location. The
              // next recovery can inspect both using the refreshed intent.
              return;
            }
            if (
              await locked.updateStatus(
                live.tenantId,
                live.id,
                { status: 'available', failureReason: null },
                this.now()
              )
            )
              promoted += 1;
          });
          return;
        }
        await this.blobs.discardStaging(live.id).catch(() => {});
        await store.updateStatus(
          live.tenantId,
          live.id,
          { status: 'failed', failureReason: 'bytes_missing' },
          this.now()
        );
        failed += 1;
      });
    }

    if (!this.meta.scanByStatus)
      return { promoted, repointed, failed, verified, unsupported: true };
    const available = await this.meta.scanByStatus('available', limit);
    for (const row of available) {
      // A revoked or changed original cannot be repaired with a stored copy.
      if (row.blobKey?.startsWith('originals/')) continue;
      await this.meta.coordinate(`record:${row.id}`, async (store) => {
        const live = await store.get(row.tenantId, row.id);
        if (!live || live.status !== 'available') return;
        const digest = live.digest;
        if (!digest || !digestPattern.test(digest)) {
          await store.updateStatus(
            live.tenantId,
            live.id,
            { status: 'failed', failureReason: 'digest_missing' },
            this.now()
          );
          failed += 1;
          return;
        }
        const present = live.blobKey === null ? false : await this.blobPresent(live.blobKey);
        let healthy = present;
        if (present && options.verifyDigest && live.blobKey !== null) {
          healthy = (await this.hashBlob(live.blobKey)) === digest;
          if (healthy) verified += 1;
        }
        if (healthy) return;
        // Repair: another live row for the same digest may still hold bytes.
        await store.coordinate(`blob:${digest.slice(DIGEST_PREFIX.length)}`, async (locked) => {
          const survivor = await this.findPresentBlob(
            locked,
            digest,
            async (key) =>
              options.verifyDigest ? (await this.hashBlob(key)) === digest : this.blobPresent(key),
            live.blobKey
          );
          if (survivor !== null) {
            if (
              await locked.updateStatus(
                live.tenantId,
                live.id,
                { status: 'available', blobKey: survivor, failureReason: null },
                this.now()
              )
            )
              repointed += 1;
            return;
          }
          // The key keeps the bytes reachable by GC when the volume comes back.
          if (!present && live.blobKey !== null && options.preserveMissingPublishedBytes) return;
          await locked.updateStatus(
            live.tenantId,
            live.id,
            {
              status: 'failed',
              failureReason: options.verifyDigest && present ? 'digest_mismatch' : 'bytes_missing'
            },
            this.now()
          );
          failed += 1;
        });
      });
    }
    return { promoted, repointed, failed, verified, unsupported };
  }

  private async findPresentBlob(
    store: ArtifactMetaStore,
    digest: string,
    usable: (key: string) => Promise<boolean>,
    excluded: string | null = null
  ): Promise<string | null> {
    // Each distinct candidate costs one storage probe (one HEAD on S3 during upload).
    let after: string | undefined;
    for (;;) {
      const key = await store.findLiveBlob(digest, after);
      if (!key || key === after) return null;
      if (key !== excluded && !key.startsWith('originals/') && (await usable(key))) return key;
      after = key;
    }
  }

  private async blobPresent(blobKey: string): Promise<boolean> {
    if (this.blobs.blobInfo) return (await this.blobs.blobInfo(blobKey)) !== null;
    let reader: ArtifactByteReader;
    try {
      reader = await this.blobs.openByteRead(blobKey);
    } catch {
      return false;
    }
    await reader.close();
    return true;
  }

  private async hashBlob(blobKey: string): Promise<string | null> {
    try {
      const hash = createSha256Hasher();
      for await (const chunk of await this.blobs.openRead(blobKey)) hash.update(chunk);
      return `${DIGEST_PREFIX}${hash.digestHex()}`;
    } catch {
      return null;
    }
  }

  /** Release a retired row's claim, or delete an unclaimed file found by a blob scan. */
  private async releaseBlobClaim(
    blobKey: string,
    store: ArtifactMetaStore = this.meta,
    record?: Pick<ArtifactRecord, 'tenantId' | 'id' | 'digest' | 'status'>
  ): Promise<boolean> {
    const digestHex = blobKey.split('/')[3]?.split('.')[0];
    const digest = digestHex ? `sha256:${digestHex}` : null;
    const fact: ArtifactReferenceFact = {
      tenantId: record?.tenantId ?? '',
      artifactId: record?.id ?? '',
      digest: record?.digest ?? digest,
      blobKey
    };
    // Serialize the last-claim check and physical deletion with publication.
    return store.coordinate(`blob:${digestHex}`, async (locked) => {
      if (record) {
        const current = await locked.findById(record.id);
        if (
          !current ||
          current.status !== record.status ||
          current.blobKey !== blobKey ||
          current.digest !== record.digest
        )
          return false;
      }
      // A scan cannot release a row's claim. Skip external lookups for claimed
      // files, but still recheck after those lookups before deleting anything.
      if (!record && this.references && (await locked.hasBlobClaim(blobKey))) return false;
      if (this.references && (await this.references.retained(fact))) return false;
      // An ID-only reference can still pin a tombstone. Only that row's
      // own retention check may detach it, even when another row shares the bytes.
      const claimed = await locked.hasBlobClaim(blobKey, record?.id);
      if (!claimed && blobKey.startsWith('originals/')) {
        if (!record || !this.originals) return false;
        const original = await locked.findById(record.id);
        if (!original) return false;
        await this.originals.release?.(original, originalLocator(original));
      } else if (!claimed) await this.blobs.deleteBlob(blobKey);
      if (!record) return !claimed;
      return locked.updateStatus(
        record.tenantId,
        record.id,
        { status: record.status, blobKey: null },
        this.now()
      );
    });
  }

  private async insertFresh(
    input: {
      tenantId: string;
      createdBy: string;
      recoveryPolicy?: 'retire-on-interruption';
      personalSource?: 'personal-file-v1';
    },
    name: string,
    mediaType: string,
    idempotencyKey: string | null
  ): Promise<ArtifactRecord> {
    const now = this.now();
    const record: ArtifactRecord = {
      id: newId(),
      ...(input.recoveryPolicy ? { recoveryPolicy: input.recoveryPolicy } : {}),
      ...(input.personalSource ? { personalSource: input.personalSource } : {}),
      tenantId: input.tenantId,
      name,
      mediaType,
      sizeBytes: 0,
      digest: null,
      status: 'uploading',
      failureReason: null,
      blobKey: null,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    const inserted = await this.meta.coordinate('storage-admission', async (store) => {
      for (const [owner, capacity, slots] of [
        [undefined, this.limits.maxStoredBytes, this.limits.maxUploads],
        [
          { tenantId: input.tenantId, createdBy: input.createdBy },
          this.limits.maxOwnerStoredBytes,
          this.limits.maxOwnerUploads
        ]
      ] as const) {
        const usage = await store.storageUsage(owner);
        if (
          usage.uploads >= slots ||
          usage.bytes + (usage.uploads + 1) * this.limits.maxObjectBytes > capacity
        )
          throw new ArtifactUploadCapacityError();
      }
      return store.insert(record, idempotencyKey);
    });
    if (!inserted) {
      throw new ArtifactError('artifact_invalid', 'idempotency key conflict');
    }
    return inserted;
  }

  private async fail(
    record: ArtifactRecord,
    reason: string,
    unconfirmedCleanupMessage?: string
  ): Promise<void> {
    await this.meta.coordinate(`record:${record.id}`, async (store) => {
      const current = await store.get(record.tenantId, record.id);
      if (current?.status !== 'uploading') return;
      try {
        await this.blobs.discardStaging(record.id);
      } catch (error) {
        if (unconfirmedCleanupMessage)
          throw new ArtifactError('artifact_write_failed', unconfirmedCleanupMessage);
        throw error;
      }
      await store.updateStatus(
        record.tenantId,
        record.id,
        { status: 'failed', failureReason: reason },
        this.now()
      );
    });
  }
}

/** Admission at the byte owner also covers internal producers, not just HTTP. */
async function* boundedUpload(content: AsyncIterable<Uint8Array>, maxBytes: number) {
  const iterator = content[Symbol.asyncIterator]();
  const deadline = Date.now() + 5 * 60_000;
  let bytes = 0;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Artifact upload deadline exceeded')),
            Math.max(1, Math.min(30_000, deadline - Date.now()))
          );
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (next.done) return;
      bytes += next.value.byteLength;
      if (bytes > maxBytes || Date.now() > deadline)
        throw new Error('Artifact upload resource limit exceeded');
      yield next.value;
    }
  } finally {
    void iterator.return?.().catch(() => {});
  }
}
