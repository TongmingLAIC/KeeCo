import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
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
import { resultRows, type ReadResultPolicy } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { validateJsonSchemaValue, type JsonSchemaNode } from '@keeco/harness/runtime/tools';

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

/** How much of a result a partial view may carry. */
interface ViewSize {
  readonly bytes: number;
  /** Characters kept from each end when no owner selects the content. */
  readonly edges: readonly number[];
  readonly generic: number;
}
/** What a call returns to the model. */
const RETURNED: ViewSize = {
  bytes: SESSION_TOOL_RESULT_BYTES,
  edges: [6144, 2048, 256],
  generic: SESSION_TOOL_RESULT_BYTES
};
/** What remains of an older result. Earlier Runs also returned this size. */
const REDUCED: ViewSize = { bytes: 8 * 1024, edges: [256], generic: 4096 };

function preview(
  tool: string,
  value: unknown,
  original: string,
  read: Record<string, string>,
  run?: { guided: boolean; legacy: boolean | 'text-only' },
  view: ViewSize = REDUCED
): string | null {
  const bytes = utf8ByteLength(original);
  if (bytes < 2048) return null;
  const policy = toolResultPolicy(tool);
  const failed = hasToolResultFailure(value);
  const selected = policy?.preview?.({
    value,
    read,
    totalCharacters: original.length,
    bytes,
    limit: view.bytes,
    failed,
    run
  });
  if (selected !== undefined)
    return selected && utf8ByteLength(selected) <= view.bytes ? selected : null;
  if (failed) return null;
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
  const details = policy?.details?.(payload);
  const lists = collectionIndex(payload);
  const facts = {
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters: original.length,
      read,
      note: 'Partial view of a recorded tool result. Read the original for omitted details; offset and maxCharacters select a range.'
    },
    retained,
    ...details?.fields,
    ...(Object.keys(lists).length ? { lists } : {})
  };
  if (!details?.omitExcerpt) {
    let text: string;
    try {
      text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    } catch {
      // JSON.parse can accept more nesting than the host serializer can emit.
      // The bounded excerpt can always use the recorded representation.
      text = original;
    }
    for (const edge of view.edges) {
      const head = text.slice(0, edge).replace(/[\uD800-\uDBFF]$/, '');
      const tail = text.slice(-edge).replace(/^[\uDC00-\uDFFF]/, '');
      const withExcerpt = JSON.stringify({
        ...facts,
        preview: text.length <= edge * 2 ? { text } : { head, tail }
      });
      if (utf8ByteLength(withExcerpt) <= view.generic) return withExcerpt;
    }
  }
  // Prefer identifiers and selections when Unicode or escaped text fills the preview.
  const indexed = JSON.stringify(facts);
  return utf8ByteLength(indexed) <= view.generic ? indexed : null;
}

/** Copy only the declared fields of a value that already passed its declared structure. */
export function declaredFields(schema: JsonSchemaNode, value: unknown): unknown {
  const node = schema.oneOf?.find((branch) => matchesDeclaration(branch, value)) ?? schema;
  if (Array.isArray(value))
    return node.items ? value.map((item) => declaredFields(node.items!, item)) : value;
  if (!node.properties || !record(value)) return value;
  return Object.fromEntries(
    Object.entries(node.properties).flatMap(([key, child]) =>
      value[key] === undefined ? [] : [[key, declaredFields(child, value[key])]]
    )
  );
}

function matchesDeclaration(schema: JsonSchemaNode, value: unknown): boolean {
  return validateJsonSchemaValue(schema, value, 'value').length === 0;
}

/**
 * The owner's own selection of a large result: its declared fields, and as many
 * rows as fit. `coverage.shown` keeps a shortened list from reading as complete.
 */
function declaredResultView(
  schema: JsonSchemaNode,
  value: unknown,
  read: Record<string, string>,
  totalCharacters: number,
  selection?: ReadResultPolicy['list']
): string | null {
  const result = declaredFields(schema, value);
  if (!record(result)) return null;
  const key =
    selection?.field ??
    (record(result.coverage)
      ? Object.keys(result).find((field) => Array.isArray(result[field]))
      : undefined);
  const pointer = key && '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
  const view = (shown?: { key: string; rows: unknown[] }, rowIndex?: Record<string, unknown>) =>
    JSON.stringify({
      historicalEvidence: {
        version: 'tool-result-preview-v1',
        totalCharacters,
        read,
        ...(shown && pointer
          ? { rowPath: pointer + '/{index}', ...(selection ? { columns: selection.columns } : {}) }
          : {}),
        ...(rowIndex ? { rowIndex } : {}),
        note: shown
          ? 'Partial view. To read one original row, set fieldPath using rowPath (zero-based). The next cursor skips all returned rows, including rows beyond coverage.shown.'
          : 'Declared fields only. Read the original for omitted details.'
      },
      result: shown
        ? {
            ...result,
            [shown.key]: shown.rows,
            coverage: {
              total: null,
              returned: (result[shown.key] as unknown[]).length,
              ...(result.coverage as object),
              shown: shown.rows.length
            }
          }
        : result
    });
  const fits = (text: string) => utf8ByteLength(text) <= SESSION_TOOL_RESULT_BYTES;
  if (!key || !Array.isArray(result[key])) {
    const text = view();
    return fits(text) ? text : null;
  }
  const source = result[key];
  const reserved = utf8ByteLength(view({ key, rows: [] })) + String(source.length).length - 1;
  const rows = resultRows(source, SESSION_TOOL_RESULT_BYTES - reserved, selection?.columns);
  // A short directory of labels can locate a row beyond the visible prefix
  // without scanning the receipt. Indexes always refer to the original order.
  const columns = selection?.indexBy;
  if (columns?.length && rows.length < source.length) {
    const entries: unknown[][] = [];
    let remaining = Math.floor(SESSION_TOOL_RESULT_BYTES * 0.6);
    for (const [index, item] of source.entries()) {
      if (!record(item)) break;
      const entry = [index, ...columns.map((key) => item[key] ?? null)];
      if ((remaining -= utf8ByteLength(JSON.stringify(entry)) + 1) < 0) break;
      entries.push(entry);
    }
    if (entries.length > rows.length) {
      const rowIndex = {
        columns: ['index', ...columns],
        entries,
        note: 'Original row indexes. Use fieldPath for the matching row. Null means absent or null.'
      };
      const cost = utf8ByteLength(view({ key, rows: [] }, rowIndex)) + String(source.length).length;
      const prefix = resultRows(source, SESSION_TOOL_RESULT_BYTES - cost, selection?.columns);
      const indexed = view({ key, rows: prefix }, rowIndex);
      if (fits(indexed)) return indexed;
    }
  }
  const page = view({ key, rows });
  return fits(page) ? page : null;
}

/** The tool states that this result may reach the model in part. */
export const canPreviewResult = (
  tool: string,
  value: unknown,
  invocation?: { args: unknown }
): boolean => toolResultPolicy(tool)?.canPreview?.(value, invocation) === true;

export function initialRunResultView(
  tool: string,
  callId: string,
  value: unknown,
  text: string,
  guidedPreview = false,
  declared?: JsonSchemaNode,
  selection?: ReadResultPolicy['list'],
  invocation?: { args: unknown }
): string | null {
  if (toolResultPolicy(tool)?.canPreview?.(value, invocation) === false) return null;
  if (
    utf8ByteLength(text) + utf8ByteLength(nativeToolReceiptLocator(callId)) <=
      SESSION_TOOL_RESULT_BYTES ||
    text !== JSON.stringify(value ?? {})
  )
    return null;
  if (declared) {
    const view = declaredResultView(
      declared,
      value,
      readbackOf('tool:' + callId, text),
      text.length,
      selection
    );
    if (view) return view;
  }
  return runResultPreview(tool, value, text, 'tool:' + callId, guidedPreview, false, RETURNED);
}

const readbackOf = (callId: string, content: string) => ({
  tool: 'agent.result',
  callId,
  part: 'result',
  expectedDigest: historyContentDigest(content)
});

function runResultPreview(
  tool: string,
  value: unknown,
  content: string,
  callId: string,
  guidedPreview = false,
  legacy: boolean | 'text-only' = false,
  view: ViewSize = REDUCED
) {
  if (
    record(value) &&
    isAttachmentTextResult(value) &&
    utf8ByteLength(content) <= ATTACHMENT_WINDOW_BYTES
  )
    return null;
  return preview(
    tool,
    value,
    content,
    readbackOf(callId, content),
    { guided: guidedPreview, legacy },
    view
  );
}

export function budgetedRunResultView(
  evidence: RunToolEvidence,
  legacy: boolean | 'text-only' = false,
  view: ViewSize = REDUCED
): string | null {
  let value: unknown = evidence.result.content;
  try {
    value = JSON.parse(evidence.result.content);
  } catch {
    if (evidence.result.encoding !== 'text') return null;
  }
  return runResultPreview(
    evidence.tool,
    value,
    evidence.result.content,
    evidence.callId,
    false,
    legacy,
    view
  );
}

/** Whether this host could have shown this text for the result, now or in an earlier version. */
export function isRunResultView(
  evidence: RunToolEvidence,
  matches: (view: string) => boolean
): boolean {
  return [RETURNED, REDUCED].some((view) =>
    ([false, 'text-only', true] as const).some((legacy) => {
      const text = budgetedRunResultView(evidence, legacy, view);
      return text !== null && matches(text);
    })
  );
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
