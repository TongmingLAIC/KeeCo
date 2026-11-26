/**
 * Splits monotonically growing streaming Markdown into settled top-level blocks
 * plus an active trailing slice so ReactMarkdown only re-parses the tail.
 *
 * Cross-block or container-scoped constructs (link reference definitions,
 * footnotes, citation source lists for `rehypeSessionMedia`, nested fences or
 * HTML blocks inside containers, multi-blank HTML blocks, containers across
 * blank lines, or adjacent image paragraphs) either stay unsplit across
 * intervening lines or fall back to full-document parsing so rendered HTML
 * matches a single unsplit pass at every streaming prefix.
 */

const GLOBAL_SYNTAX_SCAN_OVERLAP = 2048;
const REF_DEF_RE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*\[(?:[^\]\\]|\\.)+\]:/m;
const FOOTNOTE_RE = /\[\^/;
const CITATION_ENTRY_RE =
  /(?:·|&(?:middot|#0*183|#x0*b7);)[ \t]\d{4}-\d{2}-\d{2}[ \t](?:·|&(?:middot|#0*183|#x0*b7);)/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const ASCII_BLANK_RE = /^[ \t]*$/;
const HTML_START_RE = /^ {0,3}</;
const URI_AUTOLINK_RE = /^ {0,3}<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<> \t\r\n]*>/;
const EMAIL_AUTOLINK_RE =
  /^ {0,3}<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/;
const HTML_TYPE1_OPEN_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|\/>|$)/i;
const HTML_TYPE2_OPEN_RE = /^ {0,3}<!--/;
const HTML_TYPE3_OPEN_RE = /^ {0,3}<\?/;
const HTML_TYPE5_OPEN_RE = /^ {0,3}<!\[CDATA\[/;
const HTML_TYPE4_OPEN_RE = /^ {0,3}<![A-Za-z]/;
const HTML_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE2_END_RE = /-->/;
const HTML_TYPE3_END_RE = /\?>/;
const HTML_TYPE4_END_RE = />/;
const HTML_TYPE5_END_RE = /\]\]>/;
const LEADING_WS_RE = /^[ \t]/;
const CONTAINER_OR_INDENT_RE = /^(?:[ \t]| {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)| {0,3}>)/;
const CONTAINER_MARKER_PREFIX_RE =
  /^(?: {0,3}>[ \t]?| {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)| {4}|\t)/;
const NEXT_BLOCK_UNSAFE_RE =
  /^(?:[ \t]|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|!\[|=+[ \t]*$|-[ \t]*-[ \t]*-|---+[ \t]*$|\||\[[^\]]+\]:|\[\^)/;
// While a trailing line has not terminated with a completed line break, partial
// prefixes can still become an ordered/bullet marker, setext underline, image,
// link reference definition, fence, or HTML block.
const PARTIAL_LINE_UNSAFE_RE = /^(?:[ \t>|<`~]|[-*+_=]|!(?:\[|$)|\d+[.)]?$|\[)/;
const IMAGE_ONLY_LINE_RE = /^ {0,3}!\[/;

export interface StreamingMarkdownSplitState {
  prefix: string;
  lastMarkdown: string;
  chunks: string[];
  checkedLength: number;
  hasGlobalSyntax: boolean;
}

export function createStreamingMarkdownSplitState(): StreamingMarkdownSplitState {
  return {
    prefix: '',
    lastMarkdown: '',
    chunks: [],
    checkedLength: 0,
    hasGlobalSyntax: false
  };
}

function resetSplitState(state: StreamingMarkdownSplitState): void {
  state.prefix = '';
  state.lastMarkdown = '';
  state.chunks = [];
  state.checkedLength = 0;
  state.hasGlobalSyntax = false;
}

function fallbackToFullDocument(
  state: StreamingMarkdownSplitState,
  markdown: string
): { chunks: readonly string[]; tail: string } {
  state.hasGlobalSyntax = true;
  state.prefix = '';
  state.chunks = [];
  state.checkedLength = markdown.length;
  state.lastMarkdown = markdown;
  return { chunks: state.chunks, tail: markdown };
}

function scanGlobalCrossBlockSyntax(slice: string): boolean {
  return REF_DEF_RE.test(slice) || FOOTNOTE_RE.test(slice) || CITATION_ENTRY_RE.test(slice);
}

function isHtmlStartLine(line: string): boolean {
  if (!HTML_START_RE.test(line)) return false;
  return !URI_AUTOLINK_RE.test(line) && !EMAIL_AUTOLINK_RE.test(line);
}

function htmlType1To5EndRe(line: string): RegExp | null {
  if (HTML_TYPE1_OPEN_RE.test(line)) return HTML_TYPE1_END_RE;
  if (HTML_TYPE2_OPEN_RE.test(line)) return HTML_TYPE2_END_RE;
  if (HTML_TYPE3_OPEN_RE.test(line)) return HTML_TYPE3_END_RE;
  if (HTML_TYPE5_OPEN_RE.test(line)) return HTML_TYPE5_END_RE;
  if (HTML_TYPE4_OPEN_RE.test(line)) return HTML_TYPE4_END_RE;
  return null;
}

function stripContainerMarkers(line: string): { stripped: string; hasContainerMarker: boolean } {
  let rest = line;
  let hasContainerMarker = false;
  for (;;) {
    const match = CONTAINER_MARKER_PREFIX_RE.exec(rest);
    if (!match) break;
    hasContainerMarker = true;
    rest = rest.slice(match[0].length);
  }
  return { stripped: rest, hasContainerMarker };
}

interface LineSpan {
  text: string;
  start: number;
  endWithBreak: number;
  hasNewline: boolean;
}

function nextLine(source: string, offset: number): LineSpan | null {
  if (offset >= source.length) return null;
  for (let i = offset; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10 /* \n */) {
      return {
        text: source.slice(offset, i),
        start: offset,
        endWithBreak: i + 1,
        hasNewline: true
      };
    }
    if (ch === 13 /* \r */) {
      const nextIsLf = i + 1 < source.length && source.charCodeAt(i + 1) === 10;
      return {
        text: source.slice(offset, i),
        start: offset,
        endWithBreak: nextIsLf ? i + 2 : i + 1,
        // A trailing '\r' can still merge with a subsequent '\n' during streaming,
        // so treat lone '\r' as a completed break only once another char follows.
        hasNewline: nextIsLf || i + 1 < source.length
      };
    }
  }
  return {
    text: source.slice(offset),
    start: offset,
    endWithBreak: source.length,
    hasNewline: false
  };
}

function parseFenceOpen(line: string): { char: '`' | '~'; length: number } | null {
  const openMatch = FENCE_OPEN_RE.exec(line);
  if (!openMatch) return null;
  const marker = openMatch[1]!;
  const info = openMatch[2] ?? '';
  if (marker[0] === '`' && info.includes('`')) return null;
  return { char: marker[0] as '`' | '~', length: marker.length };
}

function closesContainerCleanly(line: LineSpan): boolean {
  if (LEADING_WS_RE.test(line.text)) return false;
  if (CONTAINER_OR_INDENT_RE.test(line.text)) return false;
  if (isHtmlStartLine(line.text) || IMAGE_ONLY_LINE_RE.test(line.text)) return false;
  if (parseFenceOpen(line.text)) return false;
  if (NEXT_BLOCK_UNSAFE_RE.test(line.text)) return false;
  if (!line.hasNewline && PARTIAL_LINE_UNSAFE_RE.test(line.text)) return false;
  return true;
}

/**
 * Computes settled top-level blocks and the active streaming tail incrementally.
 * Pass the same `state` object across streaming renders for a single message;
 * non-monotonic edits reset the cache cleanly.
 */
export function splitStreamingMarkdown(
  markdown: string,
  state: StreamingMarkdownSplitState
): { chunks: readonly string[]; tail: string } {
  if (!markdown) {
    resetSplitState(state);
    return { chunks: state.chunks, tail: '' };
  }

  if (!markdown.startsWith(state.lastMarkdown) || !markdown.startsWith(state.prefix)) {
    resetSplitState(state);
  }

  if (!state.hasGlobalSyntax) {
    const overlapPos = Math.max(0, state.checkedLength - GLOBAL_SYNTAX_SCAN_OVERLAP);
    const lastBreak = Math.max(
      markdown.lastIndexOf('\n', overlapPos - 1),
      markdown.lastIndexOf('\r', overlapPos - 1)
    );
    const lineStart = overlapPos === 0 ? 0 : lastBreak + 1;
    if (scanGlobalCrossBlockSyntax(markdown.slice(lineStart))) {
      return fallbackToFullDocument(state, markdown);
    }
    state.checkedLength = markdown.length;
  } else {
    return fallbackToFullDocument(state, markdown);
  }

  let cursor = state.prefix.length;
  let chunkStart = cursor;
  let fence: { char: '`' | '~'; length: number } | null = null;
  let htmlEndRe: RegExp | null = null;
  let inContainerOrIndent = false;
  let hasContentInChunk = false;
  let chunkUnsafeUntilClosed = false;
  let chunkStartedWithHtml = false;
  let pendingSplitAfterBlank = false;
  let pendingSplitEnd = -1;

  for (;;) {
    const line = nextLine(markdown, cursor);
    if (!line) break;
    const hasFollowingText = line.endWithBreak < markdown.length;
    const isBlank = ASCII_BLANK_RE.test(line.text);

    if (fence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line.text);
      if (closeMatch) {
        const marker = closeMatch[1]!;
        if (marker[0] === fence.char && marker.length >= fence.length) {
          fence = null;
        }
      }
      cursor = line.endWithBreak;
      continue;
    }

    if (htmlEndRe) {
      if (htmlEndRe.test(line.text)) {
        htmlEndRe = null;
      }
      cursor = line.endWithBreak;
      continue;
    }

    if (isBlank) {
      if (hasContentInChunk && hasFollowingText) {
        pendingSplitAfterBlank = true;
        pendingSplitEnd = line.endWithBreak;
      }
      cursor = line.endWithBreak;
      continue;
    }

    if (pendingSplitAfterBlank) {
      const safeBefore = !inContainerOrIndent && !chunkUnsafeUntilClosed && !chunkStartedWithHtml;
      const safeNext =
        !isHtmlStartLine(line.text) &&
        !NEXT_BLOCK_UNSAFE_RE.test(line.text) &&
        (line.hasNewline || !PARTIAL_LINE_UNSAFE_RE.test(line.text));
      if (safeBefore && safeNext && pendingSplitEnd > chunkStart) {
        state.chunks.push(markdown.slice(chunkStart, pendingSplitEnd));
        chunkStart = pendingSplitEnd;
        state.prefix = markdown.slice(0, chunkStart);
        inContainerOrIndent = false;
        hasContentInChunk = false;
        chunkUnsafeUntilClosed = false;
        chunkStartedWithHtml = false;
      } else if (closesContainerCleanly(line)) {
        // A top-level, column-0 non-container paragraph closes any prior list/HTML block.
        inContainerOrIndent = false;
        chunkUnsafeUntilClosed = false;
      } else {
        chunkUnsafeUntilClosed = true;
      }
      pendingSplitAfterBlank = false;
      pendingSplitEnd = -1;
    }

    if (!hasContentInChunk) {
      hasContentInChunk = true;
      if (line.start === chunkStart && isHtmlStartLine(line.text)) {
        chunkStartedWithHtml = true;
      }
    }

    const { stripped, hasContainerMarker } = stripContainerMarkers(line.text);
    const insideContainerOrIndent = inContainerOrIndent || hasContainerMarker;
    const candidateLine = hasContainerMarker ? stripped : line.text;

    const htmlBlockEnd = htmlType1To5EndRe(insideContainerOrIndent ? candidateLine : line.text);
    if (htmlBlockEnd) {
      if (insideContainerOrIndent) {
        return fallbackToFullDocument(state, markdown);
      }
      chunkUnsafeUntilClosed = true;
      if (!htmlBlockEnd.test(line.text)) {
        htmlEndRe = htmlBlockEnd;
      }
      cursor = line.endWithBreak;
      continue;
    }

    const openedFence = parseFenceOpen(insideContainerOrIndent ? candidateLine : line.text);
    if (openedFence) {
      if (insideContainerOrIndent) {
        return fallbackToFullDocument(state, markdown);
      }
      fence = openedFence;
      cursor = line.endWithBreak;
      continue;
    }

    if (isHtmlStartLine(line.text)) {
      chunkUnsafeUntilClosed = true;
    }
    if (CONTAINER_OR_INDENT_RE.test(line.text)) {
      inContainerOrIndent = true;
      chunkUnsafeUntilClosed = true;
    } else if (IMAGE_ONLY_LINE_RE.test(line.text)) {
      chunkUnsafeUntilClosed = true;
    } else if (!line.hasNewline && PARTIAL_LINE_UNSAFE_RE.test(line.text)) {
      chunkUnsafeUntilClosed = true;
    }

    cursor = line.endWithBreak;
  }

  state.lastMarkdown = markdown;
  return {
    chunks: state.chunks,
    tail: markdown.slice(state.prefix.length)
  };
}
