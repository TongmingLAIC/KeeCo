import { requireDefaultSessionsHash } from './platform-hash.js';
import type { SessionItemView } from '@keeco/contracts';

/** Authorization metadata plus an opaque fingerprint of the COMPLETE source item.
 * Fingerprints are comparable within a store implementation, not between providers.
 * They detect drift during a read and do not grant authority or prove a tool receipt. */
export interface SessionItemEvidence extends Omit<SessionItemView, 'payload'> {
  readonly payload: {
    kind?: unknown;
    runId?: unknown;
    callId?: unknown;
    tool?: unknown;
    sourceInputSeq?: unknown;
    inputSeq?: unknown;
  };
  readonly fingerprint: string;
}

export function sessionItemEvidence(
  item: SessionItemView,
  fingerprint?: string
): SessionItemEvidence {
  const payload =
    item.payload && typeof item.payload === 'object'
      ? (item.payload as Record<string, unknown>)
      : {};
  return {
    itemId: item.itemId,
    sessionId: item.sessionId,
    kind: item.kind,
    parentItemId: item.parentItemId,
    revision: item.revision,
    throughCursor: item.throughCursor,
    audience: item.audience,
    payload: {
      kind: payload.kind,
      runId: payload.runId,
      callId: payload.callId,
      tool: payload.tool,
      sourceInputSeq: payload.sourceInputSeq,
      inputSeq: payload.inputSeq
    },
    fingerprint:
      fingerprint ?? `view-sha256:${requireDefaultSessionsHash().sha256Hex(JSON.stringify(item))}`
  };
}
