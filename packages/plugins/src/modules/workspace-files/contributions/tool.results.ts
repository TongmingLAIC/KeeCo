import { currentCapabilityId, type ProjectFileSearchHit } from '@keeco/contracts';
import { isResultRecord as record, type ToolResultProvider } from '../../../tool-results.js';
import { nativeToolReceiptLocator, SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import { truncateText, utf8ByteLength } from '@keeco/contracts/utf8';

// Page before recording the tool result so its text and continuation match the model's view.
function localSourcePage(value: Record<string, unknown>, callId: string) {
  const { text, offset, lineRange } = value;
  if (
    value.formatClass !== 'text' ||
    typeof text !== 'string' ||
    typeof offset !== 'number' ||
    typeof value.fileId !== 'string' ||
    typeof value.projectId !== 'string' ||
    !Array.isArray(value.instructions)
  )
    return value;

  const budget = SESSION_TOOL_RESULT_BYTES - utf8ByteLength(nativeToolReceiptLocator(callId));
  const fits = (page: object) => utf8ByteLength(JSON.stringify(page)) <= budget;
  if (fits(value)) return value;
  const start = (lineRange as { start: number } | undefined)?.start;
  const { nextLine: _, ...base } = value;
  const page = (prefix: string, lines: number) => ({
    ...base,
    text: prefix,
    nextOffset: offset + prefix.length,
    ...(start !== undefined
      ? {
          lineRange: { start, end: start + Math.max(1, lines) - 1 },
          ...(lines ? { nextLine: start + lines } : {})
        }
      : {})
  });
  // An oversized instruction chain needs the normal digest-bound readback. Never issue
  // an empty source page with a cursor pointing back to itself.
  if (!text || !fits(page('', 0))) return value;
  const largest = (max: number, make: (n: number) => ReturnType<typeof page>) => {
    let low = 1,
      best;
    while (low <= max) {
      const n = Math.floor((low + max) / 2);
      const candidate = make(n);
      if (fits(candidate)) {
        if (candidate.text) best = candidate;
        low = n + 1;
      } else max = n - 1;
    }
    return best;
  };
  const ends: number[] = [];
  for (let i = text.indexOf('\n'); i >= 0 && i < budget; i = text.indexOf('\n', i + 1))
    ends.push(i + 1);
  const whole = largest(ends.length, (n) => page(text.slice(0, ends[n - 1]), n));
  if (whole) return whole;
  const end = ends[0] === undefined ? Math.min(budget, text.length) : ends[0] - 1;
  const limit = text[end] === '\n' && text[end - 1] === '\r' ? end - 1 : end;
  return largest(limit, (n) => page(truncateText(text, n), 0)) ?? value;
}

// A file with many matches must not crowd all of its callers out of the preview.
function workspaceSearchPreview(hits: unknown) {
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

const provider: ToolResultProvider = (tool) => {
  const id = currentCapabilityId(tool);
  if (id === 'workspace.files.read') return { page: localSourcePage };
  if (id !== 'workspace.files.search') return;
  return {
    details(payload) {
      const searchPreview = record(payload) ? workspaceSearchPreview(payload.hits) : undefined;
      if (searchPreview) return { fields: { searchPreview }, omitExcerpt: true };
    }
  };
};

export default { order: 0, value: { module: 'workspace-files', provider } };
