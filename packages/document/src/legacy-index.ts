import { gunzipSync } from 'fflate';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import type { DocumentContentReference } from './content-core.js';
import { MAX_DOCUMENT_HANDOFF_BYTES } from './handoff.js';
import {
  DocumentError,
  type DocumentActor,
  type DocumentReceipt,
  type ProposalStatus
} from './types.js';

/** Content as a SQLite JSON index kept it: a file reference, or legacy inline bytes. */
export interface LegacyContent {
  readonly ref: DocumentContentReference | null;
  readonly bytes: Uint8Array | null;
}

export interface LegacyDocumentHistory {
  readonly revisions: readonly {
    readonly version: number;
    readonly content: LegacyContent;
    readonly digest: string;
    readonly format: string;
    readonly sourceName: string;
    readonly recordedAt: string | null;
  }[];
  readonly proposals: readonly {
    readonly id: string;
    readonly baseVersion: number;
    readonly digest: string;
    readonly content: LegacyContent;
    readonly metadata: unknown;
    readonly status: ProposalStatus;
  }[];
  readonly receipts: readonly DocumentReceipt[];
}

type Entries<T> = [string, [T, unknown][]][];

const invalid = (): never => {
  throw new DocumentError('document_invalid', 'document: stored receipt index is invalid');
};

function receiptEntries(value: unknown): Entries<string> {
  if (Array.isArray(value)) return value as Entries<string>;
  const encoded = value as { encoding?: unknown; data?: unknown } | null;
  if (encoded?.encoding !== 'gzip-base64-v1' || typeof encoded.data !== 'string') return invalid();
  let receipts: unknown;
  try {
    const compressed = decodeBase64Text(encoded.data);
    if (encodeBase64Text(compressed) !== encoded.data) throw new Error('invalid base64');
    // One byte past the limit detects an oversized stream without unbounded allocation.
    const decoded = gunzipSync(compressed, { out: new Uint8Array(MAX_DOCUMENT_HANDOFF_BYTES + 1) });
    if (decoded.length > MAX_DOCUMENT_HANDOFF_BYTES) throw new Error('receipt index too large');
    receipts = JSON.parse(decodeUtf8Bytes(decoded));
  } catch {
    return invalid();
  }
  return Array.isArray(receipts) ? (receipts as Entries<string>) : invalid();
}

function content(value: unknown): LegacyContent {
  const ref = value as DocumentContentReference;
  if (ref?.storage === 'document-object-v1') return { ref, bytes: null };
  return { ref: null, bytes: new Uint8Array((value as { data: number[] }).data) };
}

/**
 * One document's history from the JSON index SQLite hosts kept before the
 * relational tables. Only the document's own scope is read, as the index
 * reader did.
 */
export function legacyDocumentHistory(
  serialized: string,
  actor: DocumentActor,
  documentId: string
): LegacyDocumentHistory {
  const state = JSON.parse(serialized) as {
    revisions: Entries<number>;
    revisionTimes: Entries<number>;
    proposals: Entries<string>;
    receipts: unknown;
  };
  const scope = JSON.stringify([actor.tenantId, actor.userId, documentId]);
  const own = <T>(entries: Entries<T>) => entries.find(([key]) => key === scope)?.[1] ?? [];
  const receipts = receiptEntries(state.receipts);
  const times = new Map(own(state.revisionTimes).map(([version, at]) => [version, String(at)]));
  return {
    revisions: own(state.revisions).map(([version, value]) => {
      const revision = value as {
        content: unknown;
        digest: string;
        format: string;
        sourceName: string;
      };
      const at = Date.parse(times.get(version) ?? '');
      return {
        version,
        content: content(revision.content),
        digest: revision.digest,
        format: revision.format,
        sourceName: revision.sourceName,
        recordedAt: Number.isNaN(at) ? null : new Date(at).toISOString()
      };
    }),
    proposals: own(state.proposals).map(([id, value]) => {
      const proposal = value as {
        baseVersion: number;
        digest: string;
        content: unknown;
        metadata: unknown;
        status: ProposalStatus;
      };
      return {
        id,
        baseVersion: proposal.baseVersion,
        digest: proposal.digest,
        content: content(proposal.content),
        metadata: proposal.metadata,
        status: proposal.status
      };
    }),
    receipts: own(receipts).map(([key, value]) => {
      const receipt = value as DocumentReceipt;
      return { key, digest: receipt.digest, response: receipt.response };
    })
  };
}
