import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import {
  DocumentError,
  validActor,
  validDocumentFormat,
  validDocumentRevision,
  validProposal,
  validProposalStatus,
  validReceipt,
  type DocumentActor,
  type DocumentRevision,
  type DocumentProposal,
  type DocumentReceipt
} from './types.js';

/** Resource history only. No identity, grant, executable instruction or Run state. */
export interface DocumentHandoffSnapshot {
  version: 1;
  documentId: string;
  revisions: (Omit<DocumentRevision, 'id' | 'content'> & { content: string; recordedAt: string })[];
  proposals: (Omit<DocumentProposal, 'content'> & { content: string })[];
  receipts: DocumentReceipt[];
}
export const MAX_DOCUMENT_HANDOFF_BYTES = 32 * 1024 * 1024;
const invalid = (): never => {
  throw new DocumentError('document_invalid', 'document: invalid handoff snapshot');
};
const object = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((k) => !Object.hasOwn(row, k)))
    return invalid();
  return row;
};
const bytes = (value: unknown): Uint8Array => {
  if (typeof value !== 'string' || value.length > MAX_DOCUMENT_HANDOFF_BYTES) return invalid();
  const result = decodeBase64Text(value);
  if (encodeBase64Text(result) !== value) return invalid();
  return result;
};
const array = (value: unknown, max: number): unknown[] =>
  Array.isArray(value) && value.length <= max ? value : invalid();

/** Validate the wire boundary before rebuilding internal persistence; never import arbitrary state JSON. */
export function documentHandoffState(
  actor: DocumentActor,
  documentId: string,
  serialized: string
): string {
  if (!validActor(actor) || utf8ByteLength(serialized) > MAX_DOCUMENT_HANDOFF_BYTES)
    return invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return invalid();
  }
  const data = object(parsed, ['version', 'documentId', 'revisions', 'proposals', 'receipts']);
  if (data.version !== 1 || data.documentId !== documentId) return invalid();
  const revisions: [number, DocumentRevision][] = [];
  const times: [number, string][] = [];
  const revisionInputs = array(data.revisions, 256);
  if (!revisionInputs.length) return invalid();
  for (const input of revisionInputs) {
    const row = object(input, [
      'version',
      'content',
      'digest',
      'format',
      'sourceName',
      'recordedAt'
    ]);
    const { version, format, sourceName, digest, recordedAt } = row;
    if (
      version !== revisions.length + 1 ||
      typeof digest !== 'string' ||
      typeof format !== 'string' ||
      !validDocumentFormat(format) ||
      typeof sourceName !== 'string' ||
      typeof recordedAt !== 'string' ||
      !Number.isFinite(Date.parse(recordedAt))
    )
      return invalid();
    const revision: DocumentRevision = {
      id: documentId,
      version,
      content: bytes(row.content),
      digest,
      format,
      sourceName
    };
    const previous = revisions.at(-1)?.[1];
    if (
      !validDocumentRevision(revision) ||
      (previous?.format && previous.format !== format) ||
      (previous?.sourceName && previous.sourceName !== sourceName)
    )
      return invalid();
    revisions.push([version, revision]);
    times.push([version, new Date(recordedAt).toISOString()]);
  }
  const seen = new Set<string>();
  const proposals = array(data.proposals, 128).map((input) => {
    const row = object(input, ['id', 'baseVersion', 'digest', 'content', 'metadata', 'status']);
    const { id, baseVersion, digest, metadata, status } = row;
    if (
      typeof id !== 'string' ||
      typeof digest !== 'string' ||
      typeof baseVersion !== 'number' ||
      !Number.isSafeInteger(baseVersion) ||
      baseVersion > revisions.length ||
      !validProposalStatus(status) ||
      seen.has(id)
    )
      return invalid();
    const proposal: DocumentProposal = {
      id,
      baseVersion,
      digest,
      status,
      metadata,
      content: bytes(row.content)
    };
    if (!validProposal(proposal) || utf8ByteLength(JSON.stringify(metadata)) > 1024 * 1024)
      return invalid();
    seen.add(id);
    const { id: _id, ...stored } = proposal;
    return [id, stored];
  });
  seen.clear();
  const receipts = array(data.receipts, 256).map((input) => {
    const row = object(input, ['key', 'digest', 'response']);
    const { key, digest, response } = row;
    if (typeof key !== 'string' || typeof digest !== 'string' || seen.has(key)) return invalid();
    const receipt: DocumentReceipt = { key, digest, response };
    if (!validReceipt(receipt)) return invalid();
    seen.add(receipt.key);
    return [receipt.key, receipt];
  });
  const key = JSON.stringify([actor.tenantId, actor.userId, documentId]);
  return JSON.stringify(
    {
      revisions: [[key, revisions]],
      revisionTimes: [[key, times]],
      proposals: [[key, proposals]],
      receipts: [[key, receipts]]
    },
    (_key, value: unknown) =>
      value instanceof Uint8Array ? { type: 'Buffer', data: [...value] } : value
  );
}
