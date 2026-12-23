import {
  ArtifactError,
  type ArtifactMetaStore,
  type ArtifactService
} from '@keeco/artifacts/portable';
import { isEntityId } from '@keeco/ids';
import {
  DocumentError,
  documentDigest,
  validActor,
  validId,
  type DocumentActor,
  type DocumentAttachmentBytes,
  type DocumentAttachmentsPort
} from '@keeco/document/portable';

/** Owner-scoped reads and immutable publication over the shared artifact plane.
 * Publication keys are scoped by tenant and owner; public receipts retain the
 * canonical artifact UUID. Byte representation belongs to the host adapter. */
export class DocumentAttachmentOwner<
  TBytes extends Uint8Array
> implements DocumentAttachmentsPort<TBytes> {
  constructor(
    private readonly service: ArtifactService,
    private readonly meta: ArtifactMetaStore,
    private readonly bytes: (source: Uint8Array) => TBytes,
    private readonly checkResources: (bytes: number) => void = () => {},
    private readonly namespace = 'document-host',
    private readonly recoveryPolicy?: 'retire-on-interruption',
    private readonly personalSource?: 'personal-file-v1'
  ) {}

  private key(actor: DocumentActor, id: string): string {
    return `${this.namespace}:${actor.userId}:${id}`;
  }

  /** Historical public aliases stay readable; new receipts expose the byte owner's UUID. */
  private async ownedRecord(actor: DocumentActor, id: string) {
    const alias = await this.meta.findByIdempotencyKey(actor.tenantId, this.key(actor, id));
    const record = alias ?? (isEntityId(id) ? await this.meta.get(actor.tenantId, id) : null);
    return record?.createdBy === actor.userId ? record : null;
  }
  private async importKey(actor: DocumentActor, artifactId: string): Promise<string> {
    const key = await this.meta.readPublicationKey(actor.tenantId, artifactId);
    const prefix = `${this.namespace}:${actor.userId}:`;
    return key?.startsWith(prefix) ? key.slice(prefix.length) : artifactId;
  }

  private async readable(actor: DocumentActor, id: string) {
    if (!validActor(actor) || !validId(id))
      throw new DocumentError('document_invalid', 'Invalid attachment');
    const record = await this.ownedRecord(actor, id);
    if (
      !record ||
      record.createdBy !== actor.userId ||
      record.status !== 'available' ||
      !record.digest
    ) {
      throw new DocumentError('document_not_found', 'Attachment not found');
    }
    return record;
  }

  async assertReadable(actor: DocumentActor, id: string): Promise<void> {
    await this.readable(actor, id);
  }

  private async describe(
    actor: DocumentActor,
    id: string,
    record: import('@keeco/artifacts/portable').ArtifactRecord
  ) {
    if (!record.digest) throw new DocumentError('document_not_found', 'Attachment not found');
    return {
      id,
      ...(record.blobKey?.startsWith('originals/') ? { originalFile: true as const } : {}),
      artifactId: record.id,
      importKey: await this.importKey(actor, record.id),
      name: record.name,
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes,
      digest: `sha256:${record.digest.replace(/^sha256:/, '')}`
    };
  }

  async metadata(actor: DocumentActor, id: string) {
    const record = await this.readable(actor, id);
    return this.describe(
      actor,
      id,
      record.blobKey?.startsWith('originals/')
        ? await this.service.currentRecord(actor.tenantId, record.id)
        : record
    );
  }

  /** Bounded host transport reads reuse the same owner check and cancellable byte source. */
  async openReader(actor: DocumentActor, id: string, context: { signal?: AbortSignal } = {}) {
    const owned = await this.readable(actor, id);
    const { reader, record } = await this.service.openReader(actor.tenantId, owned.id, context);
    try {
      return { metadata: await this.describe(actor, id, record), reader };
    } catch (error) {
      await reader.close();
      throw error;
    }
  }

  /** A missing optional record is a value, so a normal cache miss does not fail
   * the caller's retained read guard. A present record uses the original reader. */
  async find(actor: DocumentActor, id: string): Promise<DocumentAttachmentBytes<TBytes> | null> {
    if (!validActor(actor) || !validId(id))
      throw new DocumentError('document_invalid', 'document: invalid request');
    const record = await this.ownedRecord(actor, id);
    if (!record || record.status === 'deleted') return null;
    return this.read(actor, id);
  }

  async read(actor: DocumentActor, id: string): Promise<DocumentAttachmentBytes<TBytes>> {
    if (!validActor(actor) || !validId(id)) {
      throw new DocumentError('document_invalid', 'document: invalid request');
    }
    const record = await this.ownedRecord(actor, id);
    if (record === null || record.createdBy !== actor.userId || record.status === 'deleted') {
      throw new DocumentError('document_not_found', 'document: not found');
    }
    let content: TBytes;
    let current = record;
    try {
      const { stream, record: opened } = await this.service.open(actor.tenantId, record.id);
      if (record.blobKey?.startsWith('originals/')) current = opened;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        this.checkResources(total);
        chunks.push(new Uint8Array(chunk));
      }
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      content = this.bytes(joined);
    } catch (error) {
      if (error instanceof DocumentError) throw error;
      if (error instanceof ArtifactError && error.code === 'artifact_not_found') {
        throw new DocumentError('document_not_found', 'document: not found');
      }
      if (error instanceof ArtifactError && error.code === 'artifact_gone') {
        throw new DocumentError('document_not_found', 'document: not found');
      }
      throw error;
    }
    if (
      !current.digest ||
      content.byteLength !== current.sizeBytes ||
      documentDigest(content) !== current.digest.replace(/^sha256:/, '')
    )
      throw new ArtifactError(
        'artifact_digest_mismatch',
        'Attachment bytes differ from the stored publication'
      );
    return {
      id,
      ...(record.blobKey?.startsWith('originals/') ? { originalFile: true as const } : {}),
      artifactId: record.id,
      importKey: await this.importKey(actor, record.id),
      name: record.name,
      mediaType: record.mediaType,
      content
    };
  }

  async publish(
    actor: DocumentActor,
    attachment: DocumentAttachmentBytes<TBytes>
  ): Promise<DocumentAttachmentBytes<TBytes>> {
    if (
      !validActor(actor) ||
      !validId(attachment.id) ||
      attachment.name === '' ||
      attachment.mediaType === '' ||
      attachment.content.length === 0
    ) {
      throw new DocumentError('document_invalid', 'document: invalid request');
    }
    this.checkResources(attachment.content.length);
    actor = { ...actor };
    attachment = { ...attachment, content: this.bytes(attachment.content) };
    const digest = `sha256:${documentDigest(attachment.content)}`;
    try {
      const { record } = await this.service.put({
        tenantId: actor.tenantId,
        name: attachment.name,
        mediaType: attachment.mediaType,
        content: (async function* () {
          yield new Uint8Array(attachment.content);
        })(),
        createdBy: actor.userId,
        idempotencyKey: this.key(actor, attachment.id),
        expectedDigest: digest,
        ...(this.recoveryPolicy ? { recoveryPolicy: this.recoveryPolicy } : {}),
        ...(this.personalSource ? { personalSource: this.personalSource } : {})
      });
      // The artifact service can replay a key without consuming the new stream.
      // An attachment ID denotes immutable bytes and metadata, so a different
      // publication cannot report success with the earlier artifact's content.
      if (
        record.createdBy !== actor.userId ||
        record.digest !== digest ||
        record.sizeBytes !== attachment.content.length ||
        record.name !== attachment.name.trim() ||
        record.mediaType !== attachment.mediaType.trim()
      )
        throw new DocumentError(
          'document_idempotency_conflict',
          'Attachment identity already has different content or metadata'
        );
      return {
        id: attachment.id,
        artifactId: record.id,
        name: record.name,
        mediaType: record.mediaType,
        content: this.bytes(new Uint8Array(0))
      };
    } catch (error) {
      if (error instanceof ArtifactError && error.code === 'artifact_invalid') {
        throw new DocumentError('document_invalid', 'document: invalid request');
      }
      throw error;
    }
  }
}

export class PortableDocumentHostAttachments extends DocumentAttachmentOwner<Uint8Array> {
  constructor(
    service: ArtifactService,
    meta: ArtifactMetaStore,
    options: { namespace?: string; checkResources?: (bytes: number) => void } = {}
  ) {
    super(
      service,
      meta,
      (bytes) => new Uint8Array(bytes),
      options.checkResources,
      options.namespace
    );
  }
}
