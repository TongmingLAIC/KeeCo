import type { ExecutionBinding } from '@keeco/agent-runtime';
import { ATTACHMENT_TURN_BYTES } from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { AttachmentUnderstanding } from '@keeco/plugins/documents';
import { shippedSessionToolRole } from './session-tool-roles.js';

export const ATTACHMENT_WINDOW_BYTES = 24 * 1024;
export { ATTACHMENT_TURN_BYTES };

export function sessionAttachmentOptions(
  tools: readonly Pick<ExecutionBinding['tools'][number], 'capability' | 'sessionRole'>[],
  count: number
) {
  const reader =
    tools.find(
      (tool) => (tool.sessionRole ?? shippedSessionToolRole(tool.capability)) === 'attachmentReader'
    )?.capability ?? null;
  return {
    reader,
    maxBytes: Math.floor(ATTACHMENT_TURN_BYTES / Math.max(1, count))
  };
}

type Source = Pick<
  AttachmentUnderstanding,
  'attachmentId' | 'name' | 'contentDigest' | 'text' | 'coverage'
> & {
  format: string;
  structure?: Record<string, unknown>;
};

function documentLocations(source: Source) {
  const locations: [number, string][] = [];
  const structure = source.structure;
  if (!structure) return locations;
  let from = 0;
  const mark = (text: string, id: string) => {
    const offset = source.text.indexOf(text, from);
    if (offset === -1) return;
    locations.push([offset, id]);
    from = offset + text.length;
  };
  if (source.format === 'docx' && Array.isArray(structure.blocks))
    for (const block of structure.blocks) {
      if (!block?.text || !block.blockId) continue;
      const cell = block.table ? `@${block.table}[${block.row},${block.column}]` : '';
      mark(block.text, block.blockId + cell);
    }
  if (source.format === 'pptx' && Array.isArray(structure.slides))
    for (const slide of structure.slides) mark(`幻灯片：${slide.slideId}`, String(slide.slideId));
  if (source.format === 'xlsx' && Array.isArray(structure.sheets))
    for (const sheet of structure.sheets)
      mark(`工作表：${sheet.name ?? sheet.sheetId}`, String(sheet.name ?? sheet.sheetId));
  if (source.format === 'pdf' && Array.isArray(structure.pages))
    for (const page of structure.pages)
      if (Number.isSafeInteger(page?.textOffset))
        locations.push([page.textOffset, `page ${page.page}`]);
  return locations;
}

export function attachmentTextWindow(
  source: Source,
  options: { offset?: number; maxCharacters?: number; maxBytes?: number; reader?: string | null },
  verifiedPreview = false
) {
  const { text, format, structure } = source;
  const {
    offset = 0,
    reader,
    maxCharacters = text.length,
    maxBytes = reader === undefined ? ATTACHMENT_WINDOW_BYTES : ATTACHMENT_TURN_BYTES
  } = options;
  const insidePair = (index: number) =>
    index > 0 &&
    text.charCodeAt(index - 1) >= 0xd800 &&
    text.charCodeAt(index - 1) <= 0xdbff &&
    text.charCodeAt(index) >= 0xdc00 &&
    text.charCodeAt(index) <= 0xdfff;
  if (offset > text.length || insidePair(offset))
    throw new Error('attachment_text_offset_out_of_range');
  const locations = documentLocations(source);
  const first = Math.max(
    0,
    locations.findLastIndex(([start]) => start <= offset)
  );
  const pages = Array.isArray(structure?.pages) ? structure.pages : [];
  const missing = pages.filter((page) => page?.hasExtractableText === false);
  const statistics = structure?.statistics as Record<string, unknown> | undefined;
  const base = {
    attachmentId: source.attachmentId,
    name: source.name,
    contentDigest: source.contentDigest,
    format,
    ...(format !== 'text' ? { handling: 'document-structure' } : {}),
    ...(format === 'pdf'
      ? {
          pageCount: structure?.pageCount ?? pages.length,
          ...(missing.length
            ? { missingPageCount: missing.length, firstMissingPage: missing[0].page }
            : {})
        }
      : {}),
    ...(format === 'docx' && Array.isArray(structure?.blocks)
      ? {
          paragraphs: statistics?.paragraphs ?? locations.length,
          tables:
            statistics?.tables ?? structure.blocks.filter((block) => block?.type === 'table').length
        }
      : {}),
    sourceCoverage: source.coverage,
    totalCharacters: text.length,
    offset,
    ...(verifiedPreview ? { verifiedPreviewEnd: offset } : {})
  };
  const take = (end: number) => {
    const partial = offset > 0 || end < text.length || source.coverage !== 'complete';
    const anchors = [];
    for (let index = first; index < locations.length && locations[index]![0] < end; index++)
      anchors.push(locations[index]!);
    return {
      ...base,
      coverage: partial ? 'partial' : 'complete',
      ...(end < text.length ? { nextOffset: end } : {}),
      ...(anchors.length ? { locations: anchors } : {}),
      ...(partial && reader === null
        ? {
            notice:
              'Attachment reader unavailable. Report the unread portion and request a smaller extract if needed.'
          }
        : partial && reader
          ? {
              notice: `Use ${reader} with attachmentId and digest=contentDigest. For a specific range jump directly to target.offset. For a full review follow nextOffset and fill every gap.${format === 'pdf' ? ' PDF scans need mode=pages.' : ''} Report any gaps.`
            }
          : {}),
      text: text.slice(offset, end)
    };
  };
  // Spend the larger allowance only when the entire extracted text fits on the first call.
  if (
    reader &&
    maxBytes > ATTACHMENT_WINDOW_BYTES &&
    source.coverage === 'complete' &&
    text.length <= maxBytes &&
    text.length <= maxCharacters
  ) {
    const complete = take(text.length);
    if (utf8ByteLength(JSON.stringify(complete)) <= maxBytes) return complete;
  }
  const limit = reader ? Math.min(ATTACHMENT_WINDOW_BYTES, maxBytes) : maxBytes;
  const fits = (end: number) => utf8ByteLength(JSON.stringify(take(end))) <= limit;
  let high = Math.min(text.length, offset + maxCharacters, offset + limit);
  let end = high;
  if (!fits(end)) {
    end = offset;
    while (end < high) {
      const middle = Math.ceil((end + high) / 2);
      if (fits(middle)) end = middle;
      else high = middle - 1;
    }
  }
  if (insidePair(end)) end--;
  if (end === offset && (offset < text.length || !fits(end)))
    throw new Error('attachment_text_window_too_small');
  if (end < text.length && end - offset !== options.maxCharacters) {
    const tail = offset + Math.floor((end - offset) * 0.85);
    const line = text.slice(tail, end).lastIndexOf('\n');
    if (line !== -1) end = tail + line + 1;
  }
  return take(end);
}
