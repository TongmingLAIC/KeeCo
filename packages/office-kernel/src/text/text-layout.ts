import { graphemeSegments } from 'unicode-segmenter/grapheme';
import { advanceWithFonts, type EmbeddedFontMetrics } from './render-font.js';

export type DisplayAlign = 'left' | 'center' | 'right' | 'justify' | 'distribute';

// With no a:lnSpc, OOXML derives line spacing from the largest text size on
// the line. SVG does not expose the source font's line metrics, so use a
// compact Latin estimate and a taller CJK estimate until font metrics are
// available. Explicit paragraph spacing always wins.
export function paragraphLineHeight(paragraph: DisplayParagraph): number {
  const hasCJK = paragraph.runs.some((run) => /[\u3400-\u9FFF\uF900-\uFAFF]/u.test(run.text));
  return paragraphSize(paragraph) * (paragraph.lineSpacing ?? (hasCJK ? 1.2 : 1));
}

export interface DisplayRun {
  text: string;
  fontSizePt: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  baseline?: number;
  characterSpacingPt?: number;
  highlightColor?: string;
  color?: string | undefined;
  latin?: string;
  ea?: string;
}

export interface DisplayBullet {
  kind: 'char' | 'number';
  char?: string;
  numberType?: string;
  color?: string | undefined;
}

export interface DisplayParagraph {
  runs: DisplayRun[];
  align: DisplayAlign;
  level: number;
  bullet?: DisplayBullet;
  marginLeftPx?: number;
  lineSpacing?: number;
  /** Scalar offsets of native soft breaks inside a paragraph. */
  softBreakOffsets?: number[];
  spaceBeforePx?: number | undefined;
  spaceAfterPx?: number | undefined;
}

export function paragraphSize(paragraph: DisplayParagraph): number {
  const max = paragraph.runs.reduce((value, run) => Math.max(value, run.fontSizePt), 0);
  return Math.max(4, max * 1.333);
}

const metrics = {
  advance(text: string, size: number): number {
    let total = 0;
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code > 0x2e7f || char === '—' || char === '…') total += size;
      else if (char === ' ') total += size * 0.28;
      else if ("iljI.,:;'`|!".includes(char)) total += size * 0.3;
      else if ('ftr-()[]{}'.includes(char)) total += size * 0.4;
      else if ('MW'.includes(char)) total += size;
      else if ('mw'.includes(char)) total += size * 0.85;
      else if (char >= 'A' && char <= 'Z') total += size * 0.68;
      else if (char >= 'a' && char <= 'z') total += size * 0.53;
      else if (char >= '0' && char <= '9') total += size * 0.556;
      else total += size * 0.5;
    }
    return total;
  }
};

// East Asian line breaking: closing marks never start a line, opening marks never end one.
const NO_LINE_START = new Set('，。、；：？！）》」』】〕〉”’…—·％‰℃,.;:?!)]}%');
const NO_LINE_END = new Set('（《「『【〔〈“‘([{');

/** East Asian text breaks between any two characters; the numbers and Latin words in it stay whole. */
function cjkPieces(segment: string): string[] {
  const pieces: string[] = [];
  let word = false;
  for (const { segment: part } of graphemeSegments(segment)) {
    const joins = /^[0-9A-Za-z.,%+-]$/.test(part);
    if (joins && word && pieces.at(-1)!.length < 20) pieces[pieces.length - 1] += part;
    else pieces.push(part);
    word = joins;
  }
  return pieces;
}

export function wrapParagraph(
  paragraph: DisplayParagraph,
  maxWidth: number,
  fonts: EmbeddedFontMetrics[] = [],
  /** Receives the indexes of lines ended by an explicit break (\n / <a:br>). */
  breakEndedLines?: Set<number>
): string[][] {
  const lines: string[][] = [];
  let line: string[] = [];
  let used = 0;
  let endedWithBreak = false;
  const push = (force = false) => {
    if (line.length || force) lines.push(line);
    line = [];
    used = 0;
  };
  for (const run of paragraph.runs) {
    const size = run.fontSizePt * 1.333;
    for (const chunk of run.text.split(/(\n)/)) {
      if (chunk === '\n') {
        // The line being closed ends with a hard break, so PowerPoint never
        // justifies it. It becomes lines[lines.length] once pushed.
        breakEndedLines?.add(lines.length);
        push(true);
        endedWithBreak = true;
        continue;
      }
      for (const segment of chunk.split(/(\s+)/)) {
        if (segment === '') continue;
        const isSpace = /^\s+$/.test(segment);
        const pieces: string[] = isSpace
          ? [segment]
          : [...segment].some((char) => (char.codePointAt(0) ?? 0) > 0x2e7f)
            ? cjkPieces(segment)
            : segment.length > 20
              ? (segment.match(/.{1,10}/gs) ?? [segment])
              : [segment];
        const measure = (piece: string) =>
          Math.max(
            0,
            advanceWithFonts(
              piece,
              size,
              fonts,
              (text, next) => metrics.advance(text, next) * (run.bold ? 1.08 : 1)
            ) +
              [...graphemeSegments(piece)].length * (run.characterSpacingPt ?? 0) * 1.333
          );
        for (const piece of pieces) {
          // A single long Latin word must also wrap within its actual box.
          const fittingPieces =
            measure(piece) > maxWidth && !isSpace
              ? [...graphemeSegments(piece)].map((part) => part.segment)
              : [piece];
          for (const fittingPiece of fittingPieces) {
            const advance = measure(fittingPiece);
            if (line.length && used + advance > maxWidth && !isSpace) {
              let keep = line.length;
              if (NO_LINE_START.has(fittingPiece)) keep -= 1;
              while (keep > 0 && NO_LINE_END.has(line[keep - 1]!)) keep -= 1;
              const carried =
                keep > 0 && !line.slice(keep).some((part) => /\s/.test(part))
                  ? line.splice(keep)
                  : [];
              push();
              line.push(...carried);
              used = carried.reduce((total, part) => total + measure(part), 0);
            }
            endedWithBreak = false;
            line.push(fittingPiece);
            used += advance;
          }
        }
      }
    }
  }
  push(endedWithBreak);
  if (!lines.length) lines.push(['']);
  return lines;
}

export function advanceText(text: string, size: number, fonts: EmbeddedFontMetrics[] = []): number {
  return advanceWithFonts(text, size, fonts, (next, px) => metrics.advance(next, px));
}
