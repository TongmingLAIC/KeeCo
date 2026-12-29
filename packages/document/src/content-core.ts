import { assertDocumentResources } from './resource-budget.js';
export interface DocumentObjectStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array, mediaType: string): Promise<unknown>;
}
import { DocumentError, documentDigest, type DocumentActor } from './types.js';

export interface DocumentContentReference {
  storage: 'document-object-v1';
  key: string;
  digest: string;
  bytes: number;
}

/** Content addresses are storage keys, never entity identities or access tokens. */
export class DocumentContentStore {
  constructor(private readonly objects: DocumentObjectStore) {}
  private key(actor: DocumentActor, id: string, digest: string): string {
    const scope = documentDigest(
      new TextEncoder().encode(JSON.stringify([actor.tenantId, actor.userId, id]))
    );
    return `documents/v1/${scope}/${digest}`;
  }
  async put(
    actor: DocumentActor,
    id: string,
    bytes: Uint8Array
  ): Promise<DocumentContentReference> {
    assertDocumentResources(bytes.length, '文档保存', 2);
    const digest = documentDigest(bytes);
    const ref: DocumentContentReference = {
      storage: 'document-object-v1',
      key: this.key(actor, id, digest),
      digest,
      bytes: bytes.length
    };
    // An existing immutable object can be reused only after integrity verification.
    const existing = await this.objects.get(ref.key);
    if (!existing || documentDigest(existing) !== digest || existing.length !== bytes.length) {
      await this.objects.put(ref.key, bytes, 'application/octet-stream');
    }
    await this.get(actor, id, ref);
    return ref;
  }
  async get(actor: DocumentActor, id: string, ref: DocumentContentReference): Promise<Uint8Array> {
    if (
      ref.storage !== 'document-object-v1' ||
      !/^[a-f0-9]{64}$/.test(ref.digest) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 0 ||
      ref.key !== this.key(actor, id, ref.digest)
    ) {
      throw new DocumentError('document_invalid', 'document：内容引用无效。');
    }
    assertDocumentResources(ref.bytes, '文档读取', 2);
    const bytes = await this.objects.get(ref.key);
    if (!bytes || bytes.length !== ref.bytes || documentDigest(bytes) !== ref.digest)
      throw new DocumentError(
        'document_invalid',
        'document：文件缺失或完整性校验失败。'
      );
    return bytes;
  }
}
