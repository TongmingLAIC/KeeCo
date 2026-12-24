import { shippedSessionToolRole } from './session-tool-roles.js';
import { ATTACHMENT_WINDOW_BYTES } from './attachment-text-window.js';
import {
  historyContentDigest,
  isAttachmentTextResult,
  nativeToolReceiptLocator,
  SESSION_TOOL_RESULT_BYTES,
  type RunToolEvidence,
  type SessionToolEvidence
} from '@keeco/agent-runtime/portable';
import { currentCapabilityId, type ProjectFileSearchHit } from '@keeco/contracts';
import { truncateText, utf8ByteLength } from '@keeco/contracts/utf8';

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

// A file with many matches must not crowd all of its callers out of the preview.
export function workspaceSearchPreview(hits: unknown) {
  if (!Array.isArray(hits) || !hits.length) return;
  const first = new Map<string, ProjectFileSearchHit>();
  const others: ProjectFileSearchHit[] = [];
  for (const hit of hits) {
    if (!record(hit)) return;
    const { path, line, column, excerpt } = hit;
    if (
      typeof path !== 'string' ||
      typeof line !== 'number' ||
      typeof column !== 'number' ||
      typeof excerpt !== 'string'
    )
      return;
    const item = { path, line, column, excerpt: truncateText(excerpt, 128) };
    if (first.has(path)) others.push(item);
    else first.set(path, item);
  }
  const items: ProjectFileSearchHit[] = [];
  let remaining = 2048;
  for (const item of [...first.values(), ...others]) {
    const bytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (bytes > remaining) continue;
    remaining -= bytes;
    items.push(item);
  }
  return { items, omittedHits: hits.length - items.length };
}

// Keep the execution status and diagnostics together even if a failing command
// filled the output budget. The original bounded streams remain in the ledger.
function localCommandPreview(
  receipt: Record<string, unknown>,
  read: Record<string, string>,
  totalCharacters: number
) {
  const page = receipt.executions;
  const history = { version: 'tool-result-preview-v1', totalCharacters, read };
  if (Array.isArray(page) && page.length > 1) {
    if (!page.some((row) => record(row) && row.sourceSnapshotVersion === 'code-tree-v2'))
      return null;
    const executions = [];
    for (const row of page) {
      if (!record(row) || typeof row.id !== 'string') return null;
      const result = record(row.result) ? row.result : null;
      executions.push({
        id: row.id,
        sessionId: row.sessionId,
        status: row.status,
        failureStage: row.failureStage,
        sourceCurrent: row.sourceCurrent,
        scoped: Array.isArray(row.sourcePaths),
        result: result && {
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          canceled: result.canceled,
          outputTruncated: [result.stdout, result.stderr].some((s) => record(s) && s.truncated)
        }
      });
    }
    const index = JSON.stringify({
      executions,
      nextCursor: receipt.nextCursor,
      historicalEvidence: {
        ...history,
        note: 'Execution index only. Use project.process.review with executionId for the command, scope, diagnostics and output.'
      }
    });
    return utf8ByteLength(index) <= SESSION_TOOL_RESULT_BYTES ? index : null;
  }
  const value = Array.isArray(page) ? page[0] : receipt;
  if (!record(value)) return null;
  if (value.sourceSnapshotVersion !== 'code-tree-v2' || !record(value.result)) return null;
  const result = { ...value.result };
  const omitted: string[] = [];
  for (const key of ['stdout', 'stderr']) {
    const output = result[key];
    if (!record(output) || typeof output.text !== 'string') return null;
    const text = output.text;
    if (utf8ByteLength(text) < 768) continue;
    const stream = { ...output };
    delete stream.text;
    if (!record(value.diagnostics) || !value.diagnostics.excerpts) {
      stream.head = truncateText(text, 160);
      stream.tail = text.slice(-240).replace(/^[\uDC00-\uDFFF]/, '');
    }
    result[key] = stream;
    omitted.push('result.' + key + '.text');
  }
  const view: Record<string, unknown> = { ...value, result };
  for (const key of ['excluded', 'sourcePaths', 'command']) {
    if (!Array.isArray(view[key]) || utf8ByteLength(JSON.stringify(view[key])) <= 1024) continue;
    omitted.push(key);
    view[key + 'Count'] = view[key].length;
    delete view[key];
  }
  if (!omitted.length) return null;
  const content = JSON.stringify({
    ...(Array.isArray(page) ? { ...receipt, executions: [view] } : view),
    historicalEvidence: {
      ...history,
      omitted: Array.isArray(page) ? omitted.map((path) => 'executions[0].' + path) : omitted,
      note: 'Partial command receipt. Read omitted fields from this result. Stream truncation still applies.'
    }
  });
  return utf8ByteLength(content) <= SESSION_TOOL_RESULT_BYTES ? content : null;
}

function preview(
  tool: string,
  value: unknown,
  original: string,
  read: Record<string, string>
): string | null {
  const bytes = utf8ByteLength(original);
  if (bytes < 2048) return null;
  if ((tool === 'project.process.run' || tool === 'project.process.review') && record(value)) {
    const command = localCommandPreview(value, read, original.length);
    if (command && utf8ByteLength(command) < bytes) return command;
  }
  if (hasToolResultFailure(value)) return null;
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
  const searchPreview =
    currentCapabilityId(tool) === 'workspace.files.search' && record(payload)
      ? workspaceSearchPreview(payload.hits)
      : undefined;
  const lists = collectionIndex(payload);
  const view = {
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters: original.length,
      read,
      note: 'Partial view of a recorded tool result. Read the original for omitted details; offset and maxCharacters select a range.'
    },
    retained,
    searchPreview,
    ...(Object.keys(lists).length ? { lists } : {})
  };
  if (!searchPreview) {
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
    const withExcerpt = JSON.stringify({
      ...view,
      preview: text.length <= 512 ? { text } : { head, tail }
    });
    if (utf8ByteLength(withExcerpt) <= 4096) return withExcerpt;
  }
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
  return runResultPreview(tool, value, text, 'tool:' + callId);
}

function runResultPreview(tool: string, value: unknown, content: string, callId: string) {
  if (
    record(value) &&
    isAttachmentTextResult(value) &&
    utf8ByteLength(content) <= ATTACHMENT_WINDOW_BYTES
  )
    return null;
  return preview(tool, value, content, {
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
  return runResultPreview(evidence.tool, value, evidence.result.content, evidence.callId);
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
  return preview(evidence.tool, body.result, evidence.content, {
    tool: 'session.evidence.read',
    reference: evidence.reference,
    digest: evidence.digest,
    part: 'receipt'
  });
}
