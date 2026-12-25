import {
  OfficeError,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  walkElements,
  type XmlElement
} from '@keeco/office-kernel';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const encode = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

export interface WordBookmarkCommand {
  type: 'setBookmark';
  blockId: string;
  start: number;
  count: number;
  expectedText: string;
  name: string;
}

export interface WordBookmarkRange {
  name: string;
  /** Scalar offsets into the paragraph text; a caret bookmark has start === end. */
  start: number;
  end: number;
}

/** Word bookmark names: a letter/underscore, then letters/digits/underscore,
 * at most 40 characters. Stricter than Word's own set so a `#name` hyperlink
 * target never needs quoting. */
export function validWordBookmarkName(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(value);
}

/** Every bookmark already in the paragraph, by name and scalar range. */
export function wordParagraphBookmarks(
  paragraph: XmlElement,
  textOf: (node: XmlElement) => string
): WordBookmarkRange[] {
  const starts = new Map<string, { name: string; offset: number }>();
  const found: WordBookmarkRange[] = [];
  let offset = 0;
  for (const node of paragraph.children) {
    if (node.kind !== 'element' || node.ns !== W) continue;
    if (node.localName === 'bookmarkStart') {
      const name = attr(node, 'name', W);
      if (name) starts.set(attr(node, 'id', W) ?? '', { name, offset });
      continue;
    }
    if (node.localName === 'bookmarkEnd') {
      const start = starts.get(attr(node, 'id', W) ?? '');
      if (start) found.push({ name: start.name, start: start.offset, end: offset });
      continue;
    }
    if (node.localName === 'r' || node.localName === 'hyperlink')
      offset += [...textOf(node)].length;
  }
  return found;
}

/** Paragraph-level bookmark readback for inspect, keyed by paragraph element. */
export function documentBookmarks(
  document: Uint8Array,
  textOf: (node: XmlElement) => string
): Map<XmlElement, WordBookmarkRange[]> {
  const root = parseXml(document);
  const byParagraph = new Map<XmlElement, WordBookmarkRange[]>();
  walkElements(root, (node) => {
    if (node.ns !== W || node.localName !== 'p') return;
    const found = wordParagraphBookmarks(node, textOf);
    if (found.length) byParagraph.set(node, found);
  });
  return byParagraph;
}

/**
 * Insert `bookmarkStart`/`bookmarkEnd` around a native text range. A zero-count
 * range places both markers at the caret, producing a Word point bookmark.
 *
 * The paragraph is rebuilt in one pass rather than patched twice: bookmark
 * markers are zero-width children of `<w:p>` that sit between runs, so a
 * position that falls inside a run splits that run at a grapheme boundary and
 * the marker lands between the two halves. Splitting inside a hyperlink keeps
 * both halves inside the same `<w:hyperlink>` wrapper so the link is preserved.
 */
export function applyWordBookmark(
  bytes: Uint8Array,
  paragraph: XmlElement,
  command: WordBookmarkCommand,
  textOf: (node: XmlElement) => string,
  canSplit: (node: XmlElement) => boolean,
  textMarkup: (text: string, prefix: string) => string,
  /** Bookmark ids already used anywhere in the document; Word requires ids to
   *  be unique document-wide, not just within the paragraph. */
  usedIds?: ReadonlySet<number>
): Uint8Array {
  if (!validWordBookmarkName(command.name))
    throw new OfficeError('operationInvalid', 'Word bookmark name is invalid.');
  const text = textOf(paragraph),
    chars = [...text],
    end = command.start + command.count;
  if (end > chars.length || chars.slice(command.start, end).join('') !== command.expectedText)
    throw new OfficeError('operationInvalid', 'Word bookmark range no longer matches its text.');
  if (
    [...wordParagraphBookmarks(paragraph, textOf)].some(
      (bookmark) => bookmark.name.toLowerCase() === command.name.toLowerCase()
    )
  )
    throw new OfficeError(
      'operationInvalid',
      `Bookmark "${command.name}" already exists in this paragraph.`
    );

  const id = nextBookmarkId(paragraph, usedIds);
  const startName = paragraph.prefix ? `${paragraph.prefix}:bookmarkStart` : 'bookmarkStart';
  const endName = paragraph.prefix ? `${paragraph.prefix}:bookmarkEnd` : 'bookmarkEnd';
  const safe = escapeXmlText(command.name).replace(/"/g, '&quot;');
  const startMarkup = `<${startName} w:id="${id}" w:name="${safe}"/>`;
  const endMarkup = `<${endName} w:id="${id}"/>`;

  const raw = (node: XmlElement) => decode(bytes.subarray(node.start, node.end));
  let offset = 0;

  // Render one run holding `slice` of its text, keeping its own rPr and open
  // tag so formatting survives a split.
  const runFragment = (run: XmlElement, slice: string) => {
    const open = decode(bytes.subarray(run.start, run.openEnd));
    const close = decode(bytes.subarray(run.closeStart, run.end));
    const props = directChildren(run, W, 'rPr')[0];
    return open + (props ? raw(props) : '') + textMarkup(slice, run.prefix) + close;
  };

  // The markers are children of <w:p>, never of <w:hyperlink>: Word expects
  // bookmarkStart/bookmarkEnd as direct paragraph children, and inspect reads
  // them from there. So a hyperlink is split into multiple <w:hyperlink>
  // wrappers whenever a marker falls inside it.
  let endPlaced = false;
  const markerAt = (at: number): string => {
    if (at === command.start && at === end) {
      endPlaced = true;
      return startMarkup + endMarkup;
    }
    if (at === command.start) return startMarkup;
    if (at === end) {
      endPlaced = true;
      return endMarkup;
    }
    return '';
  };

  // Walk the runs of one container, splitting at a boundary. Each returned
  // piece is either run markup (belongs inside the container's wrapper, if any)
  // or a bare marker (belongs directly under <w:p>).
  const walkRuns = (runs: XmlElement[]): { run?: string; marker?: string }[] => {
    const pieces: { run?: string; marker?: string }[] = [];
    for (const run of runs) {
      const runChars = [...textOf(run)];
      const from = offset;
      const to = offset + runChars.length;
      offset = to;
      const atStart = markerAt(from);
      if (atStart) pieces.push({ marker: atStart });
      // Dedupe so a caret (start === end) inside the run emits one marker pair.
      const splitAt = [...new Set([command.start, end])]
        .filter((at) => from < at && at < to)
        .sort((a, b) => a - b);
      if (!splitAt.length) {
        pieces.push({ run: raw(run) });
        continue;
      }
      if (!canSplit(run))
        throw new OfficeError(
          'operationUnsupported',
          'The bookmark range splits a picture or unsupported run content.'
        );
      let cursor = 0;
      for (const at of splitAt) {
        const local = at - from;
        pieces.push({ run: runFragment(run, runChars.slice(cursor, local).join('')) });
        pieces.push({ marker: markerAt(at) });
        cursor = local;
      }
      pieces.push({ run: runFragment(run, runChars.slice(cursor).join('')) });
    }
    return pieces;
  };

  const inner: string[] = [];
  for (const node of paragraph.children) {
    if (node.kind !== 'element') continue;
    if (node.ns !== W) {
      inner.push(raw(node));
      continue;
    }
    if (node.localName === 'pPr') {
      inner.push(raw(node));
      continue;
    }
    if (node.localName === 'bookmarkStart' || node.localName === 'bookmarkEnd') {
      inner.push(raw(node));
      continue;
    }
    if (node.localName === 'r') {
      for (const piece of walkRuns([node])) inner.push(piece.run ?? piece.marker ?? '');
      continue;
    }
    if (node.localName === 'hyperlink') {
      const open = decode(bytes.subarray(node.start, node.openEnd));
      const close = decode(bytes.subarray(node.closeStart, node.end));
      // Accumulate consecutive run pieces into one <w:hyperlink>; a marker
      // flushes the wrapper and is emitted as a direct paragraph child, so the
      // link is split into multiple wrappers around the markers.
      let buffered = '';
      const flush = () => {
        if (buffered) inner.push(open + buffered + close);
        buffered = '';
      };
      for (const piece of walkRuns(directChildren(node, W, 'r'))) {
        if (piece.marker) {
          flush();
          inner.push(piece.marker);
        } else if (piece.run) {
          buffered += piece.run;
        }
      }
      flush();
      continue;
    }
    inner.push(raw(node));
  }
  if (offset !== chars.length)
    throw new OfficeError('operationInvalid', 'Word bookmark position exceeds its paragraph.');
  // A range that ends at the paragraph's text end has no following run to carry
  // the end marker, so append it after the last child. A caret at the very end
  // (start === end === length) is handled here too, emitting one marker pair.
  if (command.start === chars.length && end === chars.length) inner.push(startMarkup + endMarkup);
  else if (!endPlaced) inner.push(endMarkup);
  const markup = inner.join('');
  return applyBytePatches(bytes, [
    { start: paragraph.openEnd, end: paragraph.closeStart, bytes: encode(markup) }
  ]);
}

/** Insert a run (e.g. a footnote reference) at a scalar text offset of a
 *  paragraph. The run is placed as a direct `<w:p>` child; surrounding runs are
 *  split at the boundary and keep their own `rPr`. A hyperlink that straddles the
 *  offset is split into multiple wrappers so the run never lands inside a link. */
export function insertWordRunAt(
  bytes: Uint8Array,
  paragraph: XmlElement,
  offsetChars: number,
  runMarkup: string,
  textOf: (node: XmlElement) => string
): Uint8Array {
  const text = textOf(paragraph),
    length = [...text].length;
  if (offsetChars < 0 || offsetChars > length)
    throw new OfficeError('operationInvalid', 'Word note position exceeds its paragraph.');
  const raw = (node: XmlElement) => decode(bytes.subarray(node.start, node.end));
  let offset = 0;
  let placed = false;
  const runFragment = (run: XmlElement, slice: string) => {
    const open = decode(bytes.subarray(run.start, run.openEnd));
    const close = decode(bytes.subarray(run.closeStart, run.end));
    const props = directChildren(run, W, 'rPr')[0];
    const textNode = (value: string) => `<w:t xml:space="preserve">${escapeXmlText(value)}</w:t>`;
    return open + (props ? raw(props) : '') + textNode(slice) + close;
  };
  const walkRuns = (runs: XmlElement[]): string[] => {
    const pieces: string[] = [];
    for (const run of runs) {
      const runChars = [...textOf(run)];
      const from = offset;
      const to = offset + runChars.length;
      offset = to;
      if (offsetChars === from) {
        pieces.push(runMarkup);
        placed = true;
      }
      if (offsetChars > from && offsetChars < to) {
        const local = offsetChars - from;
        pieces.push(runFragment(run, runChars.slice(0, local).join('')));
        pieces.push(runMarkup);
        pieces.push(runFragment(run, runChars.slice(local).join('')));
        placed = true;
        continue;
      }
      pieces.push(raw(run));
    }
    return pieces;
  };
  const inner: string[] = [];
  for (const node of paragraph.children) {
    if (node.kind !== 'element') continue;
    if (node.ns !== W || ['pPr', 'bookmarkStart', 'bookmarkEnd'].includes(node.localName)) {
      inner.push(raw(node));
      continue;
    }
    if (node.localName === 'r') {
      inner.push(...walkRuns([node]));
      continue;
    }
    if (node.localName === 'hyperlink') {
      const open = decode(bytes.subarray(node.start, node.openEnd));
      const close = decode(bytes.subarray(node.closeStart, node.end));
      const before = inner.length;
      const pieces = walkRuns(directChildren(node, W, 'r'));
      // If the run landed inside the link, emit the link halves around it so the
      // reference stays a direct paragraph child (Word reads it from there).
      const markIndex = placed && pieces.includes(runMarkup) ? pieces.indexOf(runMarkup) : -1;
      if (markIndex >= 0) {
        const head = pieces.slice(0, markIndex).join('');
        const tail = pieces.slice(markIndex + 1).join('');
        if (head) inner.push(open + head + close);
        inner.push(runMarkup);
        if (tail) inner.push(open + tail + close);
      } else {
        inner.push(open + pieces.join('') + close);
      }
      if (inner.length === before) inner.push(raw(node));
      continue;
    }
    inner.push(raw(node));
  }
  if (offset !== length)
    throw new OfficeError('operationInvalid', 'Word note position exceeds its paragraph.');
  if (!placed) inner.push(runMarkup);
  return applyBytePatches(bytes, [
    { start: paragraph.openEnd, end: paragraph.closeStart, bytes: encode(inner.join('')) }
  ]);
}

function nextBookmarkId(paragraph: XmlElement, globalUsed?: ReadonlySet<number>): number {
  const used = new Set<number>(globalUsed ?? []);
  for (const node of paragraph.children) {
    if (node.kind !== 'element' || node.ns !== W || node.localName !== 'bookmarkStart') continue;
    const id = Number(attr(node, 'id', W));
    if (Number.isSafeInteger(id)) used.add(id);
  }
  let candidate = 0;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}
