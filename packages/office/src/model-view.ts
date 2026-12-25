import { truncateText, utf8ByteLength } from '@keeco/contracts/utf8';
import { resultRows } from '@keeco/contracts/operation-result';
import { isPlainTransportJsonValue } from '@keeco/contracts/plain-transport-json';
import { slideBodyText } from './attachment-text.js';
import { OfficeArgumentError, OfficeServiceError } from './errors.js';

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const size = (value: unknown) => utf8ByteLength(JSON.stringify(value));

// Leave space for the revision, continuation and tool receipt inside the model's 8 KiB result.
const TEXT_WINDOW_BYTES = 6 * 1024;
/** One reading step of a document. */
export const READING_WINDOW_BYTES = 30 * 1024;

const listed = (issues: readonly unknown[]): Fields => ({
  issues: issues.slice(0, 12),
  ...(issues.length > 12 ? { issuesOmitted: issues.length - 12 } : {})
});

/**
 * Collects the problems a slide deck or workbook marks on single objects. A long
 * inspection reaches the model as text windows or an excerpt, without those marks.
 */
export function withIssues(metadata: unknown): unknown {
  if (!record(metadata)) return metadata;
  const issues: Fields[] = [];
  const rows = (value: unknown) => (Array.isArray(value) ? value.filter(record) : []);
  for (const [offset, slide] of rows(metadata.slides).entries()) {
    const { slideId } = slide;
    const elements = rows(slide.elements);
    if (
      slide.empty === true &&
      elements.every(({ kind }) => kind === 'shape') &&
      !slideBodyText(slide).trim()
    )
      issues.push({ code: 'emptySlide', offset, slideId });
    for (const { overflow, elementId, estimatedMaxLines } of elements)
      if (overflow === true)
        issues.push({ code: 'overflow', offset, slideId, elementId, estimatedMaxLines });
  }
  for (const { sheetId, cells, charts } of rows(metadata.sheets)) {
    for (const { cell, calculationMismatch } of rows(cells))
      if (calculationMismatch === true) issues.push({ code: 'calculationMismatch', sheetId, cell });
    for (const { chartId, calculationMismatch } of rows(charts))
      if (calculationMismatch === true)
        issues.push({ code: 'calculationMismatch', sheetId, chartId });
  }
  return { ...metadata, ...listed(issues) };
}

function wordSummary(metadata: Fields, blocks: Fields[]) {
  const outline: (Fields & { offset: number })[] = [];
  let remaining = 2500;
  let omitted = 0;
  // Prioritize chapter coverage over the first chapter's subheadings.
  for (const primary of [true, false]) {
    for (const [offset, block] of blocks.entries()) {
      const { blockId, style, text, rows, columns } = block;
      const table = block.type === 'table';
      if (primary !== (table || style === 'Heading1' || style === 'Title')) continue;
      if (!table && (typeof style !== 'string' || !/^(Title|Heading[1-9])$/.test(style))) continue;
      const label = typeof text === 'string' ? truncateText(text, 100) : '';
      const item = table
        ? { offset, blockId, type: 'table', rows, columns }
        : { offset, blockId, style, text: label, ...(label !== text ? { truncated: true } : {}) };
      const bytes = size(item) + 1;
      if (bytes > remaining) omitted++;
      else {
        remaining -= bytes;
        outline.push(item);
      }
    }
  }
  const lastBlockId = blocks.at(-1)?.blockId;
  return {
    kind: 'docx',
    ...(metadata.statistics ? { statistics: metadata.statistics } : {}),
    blockCount: blocks.length,
    ...(lastBlockId ? { lastBlockId } : {}),
    outline: outline.sort((a, b) => a.offset - b.offset),
    ...(omitted ? { outlineOmitted: omitted } : {}),
    ...listed(Array.isArray(metadata.issues) ? metadata.issues : [])
  };
}

export function modelWriteReceipt(operation: string, result: Fields, narrowed = false): Fields {
  const { format, metadata } = result;
  const word = format === 'docx';
  if (!record(metadata) || (!word && format !== 'xlsx' && format !== 'pptx')) return result;
  if (operation !== 'transact' && operation !== 'compose' && !(operation === 'create' && word))
    return result;
  // A selected paragraph cannot confer access to headings in the rest of the file.
  if (word && narrowed) {
    const safe = { ...result };
    delete safe.metadata;
    return safe;
  }
  if (word && Array.isArray(metadata.blocks)) {
    return {
      ...result,
      metadata: {
        ...wordSummary(metadata, metadata.blocks),
        ...(metadata.allocatedIds ? { allocatedIds: metadata.allocatedIds } : {}),
        ...(!metadata.statistics ? { inspectionRequired: true } : {})
      }
    };
  }
  if (word && Array.isArray(metadata.outline)) return result;
  const compact = { ...metadata };
  for (const key of [
    'inspect',
    'text',
    'blocks',
    'styles',
    'pageLayout',
    'pageStories',
    'statistics',
    'styleParts',
    'templateProfile',
    'sheets',
    'slides',
    'tables',
    'paragraphs'
  ])
    delete compact[key];
  // The kernel reopens its output before commit. Only expose the complete text
  // window bound to those exact bytes. It cannot certify layout or publication.
  const inspection = metadata.inspect;
  if (narrowed) delete compact.savedText;
  else if (
    format === 'pptx' &&
    record(inspection) &&
    typeof result.digest === 'string' &&
    inspection.sourceDigest === result.digest &&
    Array.isArray(inspection.slides) &&
    inspection.slides.length &&
    inspection.slides.every(
      (slide) =>
        record(slide) &&
        typeof slide.slideId === 'string' &&
        Array.isArray(slide.elements) &&
        slide.elements.every(record)
    )
  ) {
    try {
      const view = pptxInspectionWindow(withIssues(inspection));
      if (
        !view.next &&
        isPlainTransportJsonValue(view.metadata, 0, { nodes: 4096, bytes: TEXT_WINDOW_BYTES })
      )
        compact.savedText = view.metadata;
    } catch {
      // An unusable optional preview must not invalidate a committed write.
    }
  }
  return { ...result, metadata: { ...compact, inspectionRequired: true } };
}

export function wordInspectionWindow(
  metadata: unknown,
  target?: string,
  offset = 0,
  contentOffset = 0,
  windowBytes = TEXT_WINDOW_BYTES
) {
  if (!record(metadata) || !Array.isArray(metadata.blocks) || !metadata.blocks.every(record))
    throw new OfficeServiceError('document_invalid', 'Word blocks unavailable.');
  const all: Fields[] = metadata.blocks;
  const source = target
    ? all.filter((block) => block.blockId === target || block.table === target)
    : all;
  if (target && !source.length)
    throw new OfficeServiceError('target_missing', 'Word block not found.');
  if (offset > source.length || (contentOffset && typeof source[offset]?.text !== 'string'))
    throw new OfficeArgumentError('Use a Word block offset from the outline or next.input.');
  if (target && source.length === 1 && !offset && !contentOffset && size(source[0]) < windowBytes)
    return { metadata: { kind: 'docx', coverage: 'block', partial: true, blocks: source } };
  const overview =
    !target && !offset && !contentOffset
      ? wordSummary(metadata, all)
      : { kind: 'docx', blockCount: source.length };
  const { items: blocks, next } = textWindow(
    source,
    overview,
    offset,
    contentOffset,
    windowBytes,
    (block) => {
      const { blockId, type, style, rows, columns, table, row, column } = block;
      const item: Fields = { blockId, type, rows, columns, table, row, column };
      if (typeof style === 'string' && style.length <= 128) item.style = style;
      return item;
    }
  );
  return {
    metadata: {
      ...overview,
      coverage: 'body-text',
      offset,
      partial: Boolean(target || offset || contentOffset || next),
      blocks
    },
    next
  };
}

export function pptxInspectionWindow(
  metadata: unknown,
  offset = 0,
  contentOffset = 0,
  withReferences = false,
  windowBytes = TEXT_WINDOW_BYTES
) {
  if (!record(metadata) || !Array.isArray(metadata.slides) || !metadata.slides.every(record))
    throw new OfficeServiceError('document_invalid', 'Presentation slides unavailable.');
  const source = metadata.slides.map((slide) => {
    if (typeof slide.slideId !== 'string' || !Array.isArray(slide.elements))
      throw new OfficeServiceError('document_invalid', 'Presentation slide unavailable.');
    return {
      slideId: slide.slideId,
      ...(slide.hidden ? { hidden: true } : {}),
      text: slideBodyText(slide)
    };
  });
  if (offset > source.length || (contentOffset && !source[offset]))
    throw new OfficeArgumentError('Use a slide offset from the outline or next.input.');
  const overview: Fields = {
    kind: 'pptx',
    slideCount: source.length,
    ...(metadata.issues ? { issues: metadata.issues } : {}),
    ...(metadata.issuesOmitted ? { issuesOmitted: metadata.issuesOmitted } : {}),
    coverage: 'slide-text',
    excludes: ['notes', 'charts', 'images', 'formatting']
  };
  const page = () =>
    textWindow(source, overview, offset, contentOffset, windowBytes, ({ slideId, hidden }) => ({
      slideId,
      ...(hidden ? { hidden } : {})
    }));
  let window = page();
  if (!offset && !contentOffset && window.next) {
    const outline: Fields[] = [];
    let remaining = 2500;
    for (const [index, slide] of source.entries()) {
      const elements: Fields[] = metadata.slides[index]!.elements as Fields[];
      const title = elements.find((e) => record(e) && /^title\b|标题/i.test(String(e.name)))?.text;
      const label =
        typeof title === 'string' && title.trim()
          ? { title: truncateText(title, 80) }
          : { firstLine: truncateText(slide.text.trim().split('\n', 1)[0] ?? '', 80) };
      const item = { offset: index, ...label, ...(slide.hidden ? { hidden: true } : {}) };
      remaining -= size(item) + 1;
      if (remaining < 0) break;
      outline.push(item);
    }
    overview.outline = outline;
    if (outline.length < source.length) overview.outlineOmitted = source.length - outline.length;
    window = page();
  }
  if (withReferences) {
    // References may use spare room, but never displace text or change its continuation.
    let spare = windowBytes - size(overview) - size(window.items) - 200;
    for (const [index, item] of window.items.entries()) {
      const elements = metadata.slides[offset + index]!.elements as Fields[];
      if (spare < 64) break;
      const targets = elements.filter(
        (element) => record(element) && typeof element.elementId === 'string'
      );
      const references = resultRows(
        targets.map(({ elementId, kind, name, text }) => ({
          elementId,
          kind,
          name,
          ...(typeof text === 'string'
            ? { firstLine: truncateText(text.split('\n', 1)[0] ?? '', 48) }
            : {})
        })),
        spare - 64
      );
      if (references.length) {
        const added = { elements: references, elementCount: targets.length };
        Object.assign(item, added);
        spare -= size(added);
      }
    }
  }
  return {
    metadata: {
      ...overview,
      offset,
      partial: Boolean(offset || contentOffset || window.next),
      slides: window.items
    },
    next: window.next
  };
}

function textWindow(
  source: Fields[],
  overview: Fields,
  offset: number,
  contentOffset: number,
  windowBytes: number,
  fields: (source: Fields) => Fields
) {
  let remaining = windowBytes - size(overview) - 200;
  const items: Fields[] = [];
  let next: { offset: number; contentOffset?: number } | undefined;
  for (let index = offset; index < source.length; index++) {
    const { text } = source[index]!;
    const start = index === offset ? contentOffset : 0;
    const item = fields(source[index]!);
    if (typeof text === 'string') {
      if (start) {
        item.startCharacter = start;
        let units = 0;
        let skipped = 0;
        for (const char of text) {
          if (skipped++ === start) break;
          units += char.length;
        }
        item.text = text.slice(units);
        if (!item.text) throw new OfficeArgumentError('Use contentOffset from next.input.');
      } else item.text = text;
    }
    const bytes =
      typeof item.text === 'string' && item.text.length > remaining
        ? remaining + 1
        : size(item) + 1;
    if (bytes > remaining) {
      if (items.length) {
        next = { offset: index };
        break;
      }
      // A paragraph or slide may exceed the entire window. Continue by Unicode scalar.
      const value = item.text;
      if (typeof value !== 'string')
        throw new OfficeServiceError('document_invalid', 'Oversized text block.');
      item.text = '';
      item.truncated = true;
      item.startCharacter = start;
      remaining -= size(item);
      let count = 0;
      let units = 0;
      for (const char of value) {
        remaining -= size(char) - 2;
        if (remaining < 0) break;
        count++;
        units += char.length;
      }
      if (!count) throw new OfficeServiceError('document_invalid', 'Oversized text block.');
      item.text = value.slice(0, units);
      items.push(item);
      next = { offset: index, contentOffset: start + count };
      break;
    }
    remaining -= bytes;
    items.push(item);
  }
  return { items, next };
}
