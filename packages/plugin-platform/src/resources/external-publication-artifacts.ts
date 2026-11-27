import type { ArtifactService, ArtifactRecord } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { AppStoreError } from './catalog.js';
import { digest, SCAN_LIMITS, type ScanFile } from '@keeco/imports/scanning';
import type {
  ExternalFileReference,
  ExternalPublicationJob
} from './external-publication-types.js';
import type {
  ExternalPublicationStore,
  ExternalStoredFile,
  ExternalUploadGeneration
} from './external-publication-store.js';

/** Root adapter uses existing SecretsBox/SecretsAccess. No key or cipher implementation here. */
export interface ExternalArtifactCipher {
  seal(bytes: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  open(bytes: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}
const aad = (job: ExternalPublicationJob, file: ExternalFileReference) =>
  Buffer.from(
    JSON.stringify([
      'external-upload-v1',
      job.definition.owner.kind,
      job.definition.owner.id,
      job.definition.id,
      file.path,
      file.digest
    ])
  );
const byteDigest = (bytes: Uint8Array) => `sha256:${digest(bytes)}`;

export class ExternalPublicationArtifacts {
  constructor(
    private readonly store: ExternalPublicationStore,
    private readonly artifacts: ArtifactService,
    private readonly cipher: ExternalArtifactCipher | undefined
  ) {}
  private requireCipher(): ExternalArtifactCipher {
    if (!this.cipher) throw new AppStoreError('app_store_unavailable');
    return this.cipher;
  }
  private async ciphertext(
    job: ExternalPublicationJob,
    upload: ExternalUploadGeneration,
    artifactId: string,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const file = job.definition.files.find((file) => file.path === upload.path);
    if (
      upload.jobId !== job.definition.id ||
      !file ||
      upload.size > file.size * 4 + 1024 ||
      upload.size < 1
    )
      throw new AppStoreError('app_store_source_drift');
    const { record, reader } = await this.artifacts.openReader(
      job.definition.artifactPartitionId,
      artifactId,
      signal ? { signal } : {}
    );
    try {
      this.record(job, upload, record);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        signal?.throwIfAborted();
        const chunk = await reader.next();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > upload.size) throw new AppStoreError('app_store_source_drift');
        chunks.push(chunk.value);
      }
      const content = Buffer.concat(chunks);
      if (size !== upload.size || byteDigest(content) !== upload.digest)
        throw new AppStoreError('app_store_source_drift');
      return content;
    } finally {
      await reader.close();
    }
  }
  private record(
    job: ExternalPublicationJob,
    upload: ExternalUploadGeneration,
    record: ArtifactRecord
  ): void {
    if (
      record.tenantId !== job.definition.artifactPartitionId ||
      record.createdBy !== job.definition.scope.userId ||
      record.name !== upload.id ||
      record.mediaType !== 'application/vnd.keeco.encrypted-external-file' ||
      record.status !== 'available' ||
      record.digest !== upload.digest ||
      record.sizeBytes !== upload.size ||
      !record.blobKey
    )
      throw new AppStoreError('app_store_source_drift');
  }
  private async raw(
    job: ExternalPublicationJob,
    file: ExternalFileReference,
    upload: ExternalUploadGeneration,
    artifactId: string,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const bytes = await this.requireCipher().open(
      await this.ciphertext(job, upload, artifactId, signal),
      aad(job, file)
    );
    if (signal?.aborted) {
      bytes.fill(0);
      signal.throwIfAborted();
    }
    if (bytes.byteLength !== file.size || byteDigest(bytes) !== file.digest)
      throw new AppStoreError('app_store_source_drift');
    return bytes;
  }
  async read(job: ExternalPublicationJob, signal?: AbortSignal): Promise<ScanFile[]> {
    signal?.throwIfAborted();
    const stored = await this.store.files(job.definition.id);
    if (stored.length !== job.definition.files.length)
      throw new AppStoreError('app_store_source_drift');
    const result: ScanFile[] = [];
    try {
      for (const file of job.definition.files) {
        const row = stored.find((r) => r.path === file.path);
        if (!row) throw new AppStoreError('app_store_source_drift');
        result.push({
          path: file.path,
          content: await this.raw(job, file, row.upload, row.artifactId, signal)
        });
      }
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      for (const file of result) file.content.fill(0);
      throw error;
    }
  }
  /** A replay may finish a lost ciphertext generation; ready selected artifacts are never replaced. */
  async retain(job: ExternalPublicationJob, files?: readonly ScanFile[]): Promise<boolean> {
    const stored = await this.store.files(job.definition.id);
    for (const file of job.definition.files) {
      await this.store.guard(job, async () => {});
      const selected = stored.find((r) => r.path === file.path);
      if (selected) {
        await this.raw(job, file, selected.upload, selected.artifactId);
        continue;
      }
      let ready: ExternalStoredFile | undefined;
      for (const upload of await this.store.uploads(job.definition.id, file.path)) {
        const record = await this.artifacts.findByIdempotencyKey(
          job.definition.artifactPartitionId,
          upload.uploadKey
        );
        if (record?.status === 'available') {
          await this.raw(job, file, upload, record.id);
          ready = { path: file.path, artifactId: record.id, upload };
          break;
        }
        if (record && record.status !== 'deleted') {
          await this.store.guard(job, async () => {
            await this.store.get(job.definition.id);
          });
          await this.artifacts.retireMaterial(job.definition.artifactPartitionId, upload.uploadKey);
        }
      }
      if (!ready) {
        const source = files?.find((f) => f.path === file.path);
        if (!source) return false;
        if (source.content.byteLength !== file.size || byteDigest(source.content) !== file.digest)
          throw new AppStoreError('app_store_source_drift');
        const bytes = await this.requireCipher().seal(source.content, aad(job, file));
        if (bytes.byteLength > SCAN_LIMITS.fileBytes * 4 + 1024)
          throw new AppStoreError('app_store_source_drift');
        const id = newEntityId(),
          upload: ExternalUploadGeneration = {
            id,
            jobId: job.definition.id,
            path: file.path,
            digest: byteDigest(bytes),
            size: bytes.byteLength,
            uploadKey: `external-upload:${id}`
          };
        // Persist the ciphertext digest reference BEFORE ArtifactService can commit or collect bytes.
        await this.store.addUpload(job, upload);
        const result = await this.artifacts.put({
          tenantId: job.definition.artifactPartitionId,
          createdBy: job.definition.scope.userId,
          name: id,
          mediaType: 'application/vnd.keeco.encrypted-external-file',
          idempotencyKey: upload.uploadKey,
          expectedDigest: upload.digest,
          content: (async function* () {
            yield bytes;
          })()
        });
        await this.raw(job, file, upload, result.record.id);
        ready = { path: file.path, artifactId: result.record.id, upload };
      }
      await this.store.bindFile(job, ready.upload, ready.artifactId);
    }
    return true;
  }
  /** Reconcile only obsolete upload generations; ArtifactService owns tombstones/shared-blob GC. */
  async cleanup(job: ExternalPublicationJob): Promise<boolean> {
    let cleaned = false;
    const selected = new Set((await this.store.files(job.definition.id)).map((f) => f.upload.id));
    for (const file of job.definition.files)
      for (const upload of await this.store.uploads(job.definition.id, file.path)) {
        if (selected.has(upload.id)) continue;
        // Awaiting upload may still recover any completed generation; an active upload owns its lease.
        const current = await this.store.get(job.definition.id);
        if (!current || current.state.status === 'awaiting-upload') continue;
        const record = await this.artifacts.findByIdempotencyKey(
          job.definition.artifactPartitionId,
          upload.uploadKey
        );
        if (record && record.status !== 'deleted') {
          cleaned = true;
          if (record.status === 'available')
            await this.artifacts.remove(job.definition.artifactPartitionId, record.id);
          else
            await this.artifacts.retireMaterial(
              job.definition.artifactPartitionId,
              upload.uploadKey
            );
        }
      }
    return cleaned;
  }
}
