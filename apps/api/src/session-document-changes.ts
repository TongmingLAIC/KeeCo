import {
  DocumentError,
  documentDigest,
  type DocumentStore,
  type DocumentActor
} from '@keeco/document';
import type { SessionActorRef } from '@keeco/session';
import type { SessionDocumentChangePort } from '@keeco/genui';

/**
 * G4 session.document.change adapter: the narrow SessionDocumentChangePort
 * over the document owner's CAS commitBatch. The patch is the full
 * replacement text; the commit is conditioned on the base version the actor
 * saw, so a concurrent human/agent successor surfaces as an honest conflict
 * — never a silent overwrite. Same key+digest replays the persisted receipt
 * (the owner checks the receipt BEFORE the version CAS), which is what makes
 * the handler's replaySafe claim true. Binary office formats refuse rather
 * than corrupt bytes through a text patch.
 */
export function createSessionDocumentChangePort(store: DocumentStore): SessionDocumentChangePort {
  const actorOf = (tenantId: string, actor: SessionActorRef): DocumentActor => ({
    tenantId,
    userId:
      (actor.authorityCeiling as { onBehalfOf?: { userId?: string } } | undefined)?.onBehalfOf
        ?.userId ?? actor.id
  });
  return {
    async commit(input) {
      const documentId = input.resourceId.slice('document:'.length);
      const actor = actorOf(input.tenantId, input.actor);
      try {
        const base = await store.readDocument(
          actor,
          documentId,
          Number.parseInt(input.baseVersionRef.slice(1), 10)
        );
        if (
          base.format === 'pptx' ||
          base.format === 'docx' ||
          base.format === 'xlsx' ||
          base.format === 'pdf'
        ) {
          return { outcome: 'refused', message: '该文档格式不支持文本修改。' };
        }
        const content = Buffer.from(input.patch, 'utf8');
        const digest = documentDigest(content);
        const versionRef = `v${base.version + 1}`;
        const committed = await store.commitBatch(actor, documentId, {
          expectedVersion: base.version,
          revision: {
            id: documentId,
            version: base.version + 1,
            content,
            digest,
            format: base.format,
            sourceName: base.sourceName
          },
          proposals: [],
          receipt: {
            key: input.idempotencyKey,
            digest,
            response: { versionRef, digest: `sha256:${digest}` }
          }
        });
        const response = committed.receipt.response as { versionRef?: string; digest?: string };
        return typeof response.versionRef === 'string' && typeof response.digest === 'string'
          ? { outcome: 'committed', versionRef: response.versionRef, digest: response.digest }
          : { outcome: 'refused', message: '文档所有者未返回提交凭据。' };
      } catch (error) {
        if (error instanceof DocumentError) {
          if (error.code === 'document_version_conflict') return { outcome: 'conflict' };
          if (error.code === 'document_not_found') return { outcome: 'not_found' };
          return { outcome: 'refused', message: error.message };
        }
        return {
          outcome: 'refused',
          message: error instanceof Error ? error.message : String(error)
        };
      }
    },
    async receipt(input) {
      const documentId = input.resourceId.slice('document:'.length);
      try {
        const persisted = await store.readReceipt(
          actorOf(input.tenantId, input.actor),
          documentId,
          input.idempotencyKey
        );
        const response = persisted.response as { versionRef?: string; digest?: string } | null;
        return response &&
          typeof response.versionRef === 'string' &&
          typeof response.digest === 'string'
          ? { versionRef: response.versionRef, digest: response.digest }
          : null;
      } catch {
        return null;
      }
    }
  };
}
