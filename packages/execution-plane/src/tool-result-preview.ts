import { shippedSessionToolRole } from './session-tool-roles.js';
import {
  historyContentDigest,
  nativeToolReceiptLocator,
  SESSION_TOOL_RESULT_BYTES,
  type RunToolEvidence,
  type SessionToolEvidence
} from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Preserve operational failures even when the tool invocation itself succeeded.
export function hasToolResultFailure(value: unknown, depth = 0): boolean {
  if (!record(value)) return false;
  if (depth > 16) return true;
  if (
    value.isError === true ||
    value.success === false ||
    value.ok === false ||
    value.canceled === true ||
    value.cancelled === true ||
    value.timedOut === true ||
    (typeof value.exitCode === 'number' && value.exitCode !== 0) ||
    (typeof value.status === 'string' &&
      ['failed', 'error', 'cancelled', 'canceled', 'timed_out'].includes(value.status)) ||
    (typeof value.outcome === 'string' &&
      ['failed', 'cancelled', 'canceled', 'refused', 'unknown'].includes(value.outcome)) ||
    (value.error !== null && value.error !== undefined && value.error !== false)
  )
    return true;
  // Known result envelopes. Arbitrary document contents are never interpreted as receipts.
  const failed = (child: unknown) => hasToolResultFailure(child, depth + 1);
  return (
    [value.result, value.value, value.execution].some(failed) ||
    (Array.isArray(value.executions) && value.executions.some(failed))
  );
}

// A catalog usually carries full definitions beside small identifiers and labels.
// Keep the first identifiable rows in source order under one shared byte budget.
function collectionIndex(payload: unknown) {
  const lists: Record<string, { total: number; items: Record<string, string | number>[] }> =
    Object.create(null);
  let remaining = 1536;
  const add = (key: string, rows: unknown[]) => {
    if (!rows.length || key.length > 128 || remaining < 64) return;
    const items: Record<string, string | number>[] = [];
    let cost = utf8ByteLength(JSON.stringify({ [key]: { total: rows.length, items: [] } }));
    for (const row of rows.slice(0, 12)) {
      if (!record(row)) break;
      const fields: Record<string, string | number> = Object.create(null);
      let hasName = false,
        hasId = false;
      for (const [field, value] of Object.entries(row)) {
        const name = ['name', 'title', 'label', 'displayName'].includes(field);
        const id = field === 'id' || field === 'key' || /(?:Id|_id)$/.test(field);
        if (
          !(name || id) ||
          field.length > 64 ||
          !(
            (typeof value === 'string' && value.length > 0 && value.length <= 128) ||
            typeof value === 'number'
          )
        )
          continue;
        fields[field] = value;
        if (name) hasName = true;
        if (id) hasId = true;
      }
      const bytes = utf8ByteLength(JSON.stringify(fields)) + 1;
      if (!hasName || !hasId || cost + bytes > remaining) break;
      items.push(fields);
      cost += bytes;
    }
    if (items.length) {
      lists[key] = { total: rows.length, items };
      remaining -= cost;
    }
  };
  if (Array.isArray(payload)) add('$', payload);
  else if (record(payload))
    for (const [key, value] of Object.entries(payload)) {
      if (Array.isArray(value)) add(key, value);
    }
  return lists;
}

function preview(value: unknown, original: string, read: Record<string, string>): string | null {
  if (utf8ByteLength(original) < 2048 || hasToolResultFailure(value)) return null;
  if (
    record(value) &&
    Array.isArray(value.content) &&
    value.content.some((part) => !record(part) || part.type !== 'text')
  )
    return null;
  const payload =
    record(value) && 'value' in value && Array.isArray(value.content) ? value.value : value;
  // Keep short facts (resource IDs, revision, digest, status, pagination) verbatim.
  // Arrays and bulky objects stay in the original; neither snippet asserts coverage.
  let remaining = 1024;
  const retain = (item: unknown, depth: number) => {
    const fields: Record<string, unknown> = Object.create(null);
    if (!record(item)) return fields;
    for (const [key, value] of Object.entries(item)) {
      if (remaining <= 0) break;
      if (key.length > 128 || (typeof value === 'string' && value.length > 256)) continue;
      if (record(value) && depth < 2 && ['metadata', 'generation', 'file'].includes(key)) {
        const nested = retain(value, depth + 1);
        if (Object.keys(nested).length) fields[key] = nested;
      } else if (value === null || ['string', 'boolean', 'number'].includes(typeof value)) {
        const bytes = utf8ByteLength(JSON.stringify([key, value]));
        if (bytes > Math.min(remaining, 256)) continue;
        fields[key] = value;
        remaining -= bytes;
      }
    }
    return fields;
  };
  const retained = retain(payload, 0);
  let text: string;
  try {
    text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  } catch {
    // JSON.parse can accept more nesting than the host serializer can emit.
    // The bounded excerpt can always use the recorded representation.
    text = original;
  }
  const head = text.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(-256).replace(/^[\uDC00-\uDFFF]/, '');
  const lists = collectionIndex(payload);
  const view = {
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters: original.length,
      read,
      note: 'Partial view of a recorded tool result. Read the original for omitted details; offset and maxCharacters select a range.'
    },
    retained,
    ...(Object.keys(lists).length ? { lists } : {})
  };
  const withExcerpt = JSON.stringify({
    ...view,
    preview: text.length <= 512 ? { text } : { head, tail }
  });
  if (utf8ByteLength(withExcerpt) <= 4096) return withExcerpt;
  // Prefer identifiers and selections when Unicode or escaped text fills the preview.
  const indexed = JSON.stringify(view);
  return utf8ByteLength(indexed) <= 4096 ? indexed : null;
}

export function initialRunResultView(
  tool: string,
  callId: string,
  value: unknown,
  text: string
): string | null {
  if (tool === 'web.fetch' && record(value) && record(value.result)) {
    const status = value.result.statusCode;
    if (typeof status === 'number' && (status < 200 || status >= 300)) return null;
  }
  if (
    utf8ByteLength(text) + utf8ByteLength(nativeToolReceiptLocator(callId)) <=
      SESSION_TOOL_RESULT_BYTES ||
    text !== JSON.stringify(value ?? {})
  )
    return null;
  return runResultPreview(value, text, 'tool:' + callId);
}

function runResultPreview(value: unknown, content: string, callId: string) {
  return preview(value, content, {
    tool: 'agent.result',
    callId,
    part: 'result',
    expectedDigest: historyContentDigest(content)
  });
}

export function budgetedRunResultView(evidence: RunToolEvidence): string | null {
  let value: unknown = evidence.result.content;
  try {
    value = JSON.parse(evidence.result.content);
  } catch {
    if (evidence.result.encoding !== 'text') return null;
  }
  return runResultPreview(value, evidence.result.content, evidence.callId);
}

export function budgetedSessionResultView(evidence: SessionToolEvidence): string | null {
  if (
    evidence.tool.startsWith('agent.') ||
    evidence.tool === 'session.evidence.read' ||
    shippedSessionToolRole(evidence.tool) === 'humanInput'
  )
    return null;
  let body: unknown;
  try {
    body = JSON.parse(evidence.content);
  } catch {
    return null;
  }
  if (!record(body) || body.outcome !== 'succeeded' || !('result' in body)) return null;
  return preview(body.result, evidence.content, {
    tool: 'session.evidence.read',
    reference: evidence.reference,
    digest: evidence.digest,
    part: 'receipt'
  });
}
