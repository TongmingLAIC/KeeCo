import {
  advanceText,
  paragraphLineHeight,
  paragraphSize,
  wrapParagraph,
  type DisplayParagraph
} from './text-layout.js';
import type { EmbeddedFontMetrics } from './render-font.js';

export interface TextLayoutInput {
  paragraphs: DisplayParagraph[];
  x: number;
  y: number;
  width: number;
  height: number;
  anchor: 't' | 'ctr' | 'b';
  autofitScale: number;
}

function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const CJK_FONT_ALIASES: Record<string, string[]> = {
  微软雅黑: ['Microsoft YaHei', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC'],
  宋体: ['SimSun', 'Songti SC', 'STSong'],
  黑体: ['SimHei', 'Heiti SC', 'STHeiti'],
  楷体: ['KaiTi', 'Kaiti SC'],
  仿宋: ['FangSong', 'STFangsong']
};

function quoteFont(name: string): string {
  return /[\s\u0080-\uffff]/.test(name) ? `'${name}'` : name;
}

export function cssFontFamily(latin?: string, ea?: string, sample = ''): string {
  const cjk = /[\u3400-\u9fff]/.test(sample);
  const aliases = CJK_FONT_ALIASES[ea ?? ''] ?? [];
  const names = (cjk ? [ea, ...aliases, latin] : [latin, ea, ...aliases]).filter(
    (name): name is string => Boolean(name && name.trim())
  );
  const unique = [...new Set(names)];
  unique.push('sans-serif');
  return unique.map(quoteFont).join(', ');
}

function numberLabel(type: string, value: number): string {
  const roman = (num: number): string => {
    const table: Array<[number, string]> = [
      [1000, 'M'],
      [900, 'CM'],
      [500, 'D'],
      [400, 'CD'],
      [100, 'C'],
      [90, 'XC'],
      [50, 'L'],
      [40, 'XL'],
      [10, 'X'],
      [9, 'IX'],
      [5, 'V'],
      [4, 'IV'],
      [1, 'I']
    ];
    let out = '';
    for (const [amount, glyph] of table) {
      while (num >= amount) {
        out += glyph;
        num -= amount;
      }
    }
    return out;
  };
  const alpha = (letter: string): string =>
    String.fromCharCode(letter.charCodeAt(0) + ((value - 1) % 26));
  // OOXML ST_TextAutonumberScheme is <system><suffix>: the system picks the
  // glyphs and the suffix its decoration (period, right paren, both parens,
  // dash, minus). Split them so every scheme shares one decoration path.
  let body: string;
  if (type.startsWith('alphaLc')) body = alpha('a');
  else if (type.startsWith('alphaUc')) body = alpha('A');
  else if (type.startsWith('romanLc')) body = roman(value).toLowerCase();
  else if (type.startsWith('romanUc')) body = roman(value);
  else body = String(value); // arabic / circleNum / Chinese / Japanese numerals
  if (type.endsWith('ParenBoth')) return `(${body})`;
  if (type.endsWith('ParenR')) return `${body})`;
  if (type.endsWith('Paren')) return `(${body})`;
  if (type.endsWith('Dash2') || type.endsWith('Dash')) return `- ${body} -`;
  if (type.endsWith('Plain')) return body;
  return `${body}.`;
}

export interface PositionedTextSpan {
  startScalar?: number;
  endScalar?: number;
  text: string;
  /** Escaped presentation attributes produced only by this module. */
  attributes: string;
  /** Underlines belong to the unshifted line, independently of glyph baseline shifts. */
  underlineColor?: string;
  highlightColor?: string;
}
export interface TextLayoutLine {
  x: number;
  baselineY: number;
  fontSize: number;
  lineHeight: number;
  indent: number;
  anchor: string;
  paragraphIndex: number;
  lineIndex: number;
  startScalar: number;
  softBreak?: boolean;
  /** Width to stretch this line to. Set only for non-final justified lines. */
  justifyWidth?: number;
  /** Advance of the bullet marker, which is excluded from justifyWidth. */
  bulletAdvance?: number;
  spans: PositionedTextSpan[];
}
export interface TextLayout {
  input: TextLayoutInput;
  lines: TextLayoutLine[];
}

export function layoutText(
  paragraphs: DisplayParagraph[],
  x: number,
  y: number,
  width: number,
  height: number,
  anchor: 't' | 'ctr' | 'b',
  autofitScale: number,
  fonts: EmbeddedFontMetrics[] = []
): TextLayout {
  const blocks = paragraphs.map((paragraph) => {
    const size = paragraphSize(paragraph);
    // Lines ended by an explicit break are never justified, so the wrapper
    // reports which wrapped lines those are.
    const breakEnded = new Set<number>();
    const wrapped = wrapParagraph(
      paragraph,
      Math.max(4, width - (paragraph.marginLeftPx ?? 0)),
      fonts,
      breakEnded
    );
    return {
      paragraph,
      size,
      lineHeight: paragraphLineHeight(paragraph),
      wrapped,
      breakEnded
    };
  });
  const totalHeight = blocks.reduce(
    (sum, block) =>
      sum +
      block.wrapped.length * block.lineHeight -
      (block.paragraph.softBreakOffsets?.length ?? 0) * block.lineHeight * 0.25 +
      (block.paragraph.spaceBeforePx ?? 0) +
      (block.paragraph.spaceAfterPx ?? 0),
    0
  );
  let offsetY =
    anchor === 'ctr'
      ? y + Math.max(0, (height - totalHeight) / 2)
      : anchor === 'b'
        ? y + Math.max(0, height - totalHeight)
        : y;
  let counters = new Map<number, number>();
  const lines: TextLayoutLine[] = [];
  for (const block of blocks) {
    const { paragraph, size, lineHeight, wrapped } = block;
    const paragraphText = paragraph.runs.map((run) => run.text).join('');
    let paragraphTextCursor = 0;
    offsetY += paragraph.spaceBeforePx ?? 0;
    let numberValue = 0;
    if (paragraph.bullet?.kind === 'number') {
      numberValue = (counters.get(paragraph.level) ?? 0) + 1;
      counters.set(paragraph.level, numberValue);
    } else if (!paragraph.bullet) {
      counters = new Map();
    }
    let lineIndex = 0;
    for (const line of wrapped) {
      if (lineIndex > 0 && paragraphText[paragraphTextCursor] === '\n') paragraphTextCursor++;
      const lineStartScalar = [...paragraphText.slice(0, paragraphTextCursor)].length;
      const indent = paragraph.marginLeftPx ?? 0;
      const bulletPrefix =
        paragraph.bullet && lineIndex === 0
          ? paragraph.bullet.kind === 'char'
            ? `${paragraph.bullet.char ?? '•'} `
            : `${numberLabel(paragraph.bullet.numberType ?? 'arabicPeriod', numberValue)} `
          : '';
      let startX = x + indent;
      let textAnchor = 'start';
      if (paragraph.align === 'center') {
        startX = x + width / 2;
        textAnchor = 'middle';
      } else if (paragraph.align === 'right') {
        startX = x + width;
        textAnchor = 'end';
      }
      const baseline = offsetY + size * 0.85;
      const spans: PositionedTextSpan[] = [];
      const paragraphIndex = blocks.indexOf(block);
      // A justified line's textLength covers every glyph in the <text>. The
      // bullet is anchored at the indent, not stretched, so record its advance
      // and subtract it from the stretch target.
      let bulletAdvance = 0;
      if (bulletPrefix) {
        bulletAdvance = advanceText(bulletPrefix, size, fonts);
        spans.push({
          text: bulletPrefix,
          attributes: `font-size="${size.toFixed(2)}" fill="${escape(paragraph.bullet?.color ?? '#5B6B7C')}"`
        });
      }
      let runText = '';
      let runStyle = '';
      let underlineColor: string | undefined;
      let highlightColor: string | undefined;
      let runStartScalar = 0;
      let runEndScalar = 0;
      const flush = () => {
        if (runText)
          spans.push({
            startScalar: runStartScalar,
            endScalar: runEndScalar,
            text: runText,
            attributes: runStyle,
            ...(underlineColor ? { underlineColor } : {}),
            ...(highlightColor ? { highlightColor } : {})
          });
        runText = '';
      };
      for (const piece of line) {
        // Resolve each visual piece at its exact position. Searching every run
        // independently with includes() assigns repeated text to its first
        // occurrence (for example, every "6" after a selected first "6").
        const pieceStart = paragraphText.indexOf(piece, paragraphTextCursor);
        const pieceEnd = pieceStart < 0 ? -1 : pieceStart + piece.length;
        if (pieceStart >= 0) paragraphTextCursor = pieceEnd;
        let runOffset = 0;
        const run =
          paragraph.runs.find((candidate) => {
            const runEnd = runOffset + candidate.text.length;
            const containsPiece = pieceStart >= runOffset && pieceEnd <= runEnd;
            runOffset = runEnd;
            return containsPiece;
          }) ?? paragraph.runs[0];
        const fontSize = Math.max(4, (run?.fontSizePt ?? size / 1.333) * 1.333 * autofitScale);
        const font = run?.latin ?? 'Arial';
        const ea = run?.ea ?? '微软雅黑';
        const style = [
          `font-family="${escape(cssFontFamily(font, ea, piece))}"`,
          `font-size="${fontSize.toFixed(2)}"`,
          run?.characterSpacingPt !== undefined
            ? `letter-spacing="${(run.characterSpacingPt * 1.333 * autofitScale).toFixed(4)}"`
            : '',
          run?.baseline ? `baseline-shift="${Number((run.baseline / 1000).toFixed(3))}%"` : '',
          run?.bold ? 'font-weight="700"' : '',
          run?.italic ? 'font-style="italic"' : '',
          run?.strike ? 'text-decoration="line-through"' : '',
          `fill="${escape(run?.color ?? '#19344B')}"`
        ]
          .filter(Boolean)
          .join(' ');
        const pieceUnderlineColor = run?.underline ? (run.color ?? '#19344B') : undefined;
        const pieceHighlightColor =
          run?.highlightColor && run.highlightColor !== 'transparent'
            ? run.highlightColor
            : undefined;
        if (!runText) {
          runStyle = style;
          underlineColor = pieceUnderlineColor;
          highlightColor = pieceHighlightColor;
          runStartScalar = [...paragraphText.slice(0, pieceStart)].length;
        } else if (
          style !== runStyle ||
          underlineColor !== pieceUnderlineColor ||
          highlightColor !== pieceHighlightColor
        ) {
          flush();
          runStyle = style;
          underlineColor = pieceUnderlineColor;
          highlightColor = pieceHighlightColor;
          runStartScalar = [...paragraphText.slice(0, pieceStart)].length;
        }
        runText += piece;
        runEndScalar = [...paragraphText.slice(0, pieceEnd)].length;
      }
      flush();
      // The browser has the actual fallback-font metrics. Resetting every
      // mixed-script span to an estimated x can paint it over the prior glyph.
      // Position each wrapped line once and let its styled spans flow together.
      // Justify (两端对齐) stretches every wrapped line except the last, matching
      // PowerPoint's two-end alignment; distribute (分散对齐) stretches every
      // line, including the last and lines ended by an explicit break, so even a
      // short closing line reaches the full width. textLength on the <text> lets
      // the renderer distribute the extra advance across the line's spaces.
      const distribute = paragraph.align === 'distribute';
      const justified =
        (distribute || paragraph.align === 'justify') &&
        textAnchor === 'start' &&
        (distribute || lineIndex < wrapped.length - 1) &&
        (distribute || !block.breakEnded.has(lineIndex)) &&
        spans.length > 0;
      lines.push({
        x: startX,
        baselineY: baseline,
        fontSize: size,
        lineHeight,
        indent,
        anchor: textAnchor,
        paragraphIndex,
        lineIndex,
        startScalar: lineStartScalar,
        ...(paragraph.softBreakOffsets?.includes(lineStartScalar - 1) ? { softBreak: true } : {}),
        ...(justified ? { justifyWidth: width - indent - bulletAdvance } : {}),
        ...(justified && bulletAdvance ? { bulletAdvance } : {}),
        spans
      });
      const currentLineEndScalar = [...paragraphText.slice(0, paragraphTextCursor)].length;
      const currentLineEndsWithSoftBreak =
        paragraph.softBreakOffsets?.includes(currentLineEndScalar);
      offsetY += currentLineEndsWithSoftBreak ? lineHeight * 0.75 : lineHeight;
      lineIndex += 1;
    }
    offsetY += paragraph.spaceAfterPx ?? 0;
  }
  const input: TextLayoutInput = { paragraphs, x, y, width, height, anchor, autofitScale };
  return { input, lines };
}

export function renderText(
  paragraphs: DisplayParagraph[],
  x: number,
  y: number,
  width: number,
  height: number,
  anchor: 't' | 'ctr' | 'b',
  autofitScale: number,
  fonts: EmbeddedFontMetrics[] = []
): string {
  const layout = layoutText(paragraphs, x, y, width, height, anchor, autofitScale, fonts);
  const backgrounds: string[] = [];
  const body = layout.lines
    .map((line) => {
      // Keep the decoration below normal glyph descenders with a small visible
      // gap. Translate only this layer so text layout and hit geometry stay put.
      const underlineOffset = Math.max(2, Math.round(line.fontSize * autofitScale * 0.25));
      let underlineColor: string | undefined;
      let decoration = '';
      let spans = '';
      let highlightSpans = '';
      let bulletMarkup = '';
      for (const span of line.spans) {
        // On a justified bulleted line the marker is painted by its own <text>
        // so textLength cannot drag it off the indent. Everything else stays in
        // the body element that carries the stretch target.
        const isBulletMarker = line.bulletAdvance !== undefined && span === line.spans[0];
        if (isBulletMarker) {
          bulletMarkup = `<tspan ${span.attributes}>${escape(span.text)}</tspan>`;
          continue;
        }
        const range =
          span.startScalar === undefined
            ? ''
            : ` data-text-start="${span.startScalar}" data-text-end="${span.endScalar}"`;
        // An opaque decoration behind transparent glyphs uses the browser's
        // exact advances, including spaces, tracking and fallback fonts. Its
        // thickness forms a rectangular text background without estimated x.
        const highlightAttributes = span.attributes
          .replace(/ text-decoration="[^"]*"/g, '')
          .replace(/ fill="[^"]*"/g, '');
        if (span.highlightColor) {
          // SVG images (slide thumbnails) can keep absolute px/em decoration
          // thickness at device size while scaling text. Percentages follow
          // the rendered font size in both image and inline SVG viewports.
          highlightSpans += `<tspan ${highlightAttributes} fill="${escape(span.highlightColor)}" text-decoration="line-through 115%"><tspan fill-opacity="0">${escape(span.text)}</tspan></tspan>`;
        } else
          highlightSpans += `<tspan ${highlightAttributes} fill-opacity="0">${escape(span.text)}</tspan>`;
        const spanMarkup = `<tspan${range} data-highlight-color="${escape(span.highlightColor ?? 'transparent')}"${span.underlineColor ? ' data-underline="true"' : ''} ${span.attributes}>${escape(span.text)}</tspan>`;
        spans += spanMarkup;
        if (span.underlineColor !== underlineColor) {
          if (underlineColor) decoration += '</tspan>';
          underlineColor = span.underlineColor;
          if (underlineColor)
            decoration += `<tspan text-decoration="underline ${Math.max(1, (line.fontSize * autofitScale) / 16).toFixed(2)}px" font-size="${Math.max(4, line.fontSize * autofitScale).toFixed(2)}" fill="${escape(underlineColor)}">`;
        }
        // Reuse the browser's exact glyph advances, without painting glyphs or
        // shifting their baseline. Decoration is painted by the opaque parent.
        const attributes = span.attributes
          .replace(/ baseline-shift="[^"]*"/g, '')
          .replace(/ text-decoration="[^"]*"/g, '');
        decoration += `<tspan ${attributes} fill-opacity="0">${escape(span.text)}</tspan>`;
      }
      if (underlineColor) decoration += '</tspan>';
      // Decorations must stretch exactly like the glyphs they sit behind, or a
      // justified line's underline and highlight would end short of the text.
      const stretch =
        line.justifyWidth !== undefined
          ? ` textLength="${line.justifyWidth.toFixed(2)}" lengthAdjust="spacing"`
          : '';
      const bodyX = line.x + (line.bulletAdvance ?? 0);
      const underlines = line.spans.some((span) => span.underlineColor)
        ? `<text x="${bodyX.toFixed(2)}" y="${(line.baselineY + underlineOffset).toFixed(2)}" text-anchor="${line.anchor}"${stretch} xml:space="preserve" aria-hidden="true" pointer-events="none" data-office-decoration="underline">${decoration}</text>`
        : '';
      const highlights = line.spans.some((span) => span.highlightColor)
        ? `<text x="${bodyX.toFixed(2)}" y="${line.baselineY.toFixed(2)}" text-anchor="${line.anchor}"${stretch} xml:space="preserve" aria-hidden="true" pointer-events="none" data-office-decoration="highlight">${highlightSpans}</text>`
        : '';
      backgrounds.push(highlights);
      // Split the bullet out of a justified line: textLength would otherwise
      // stretch the gap between the marker and the text, moving the bullet away
      // from its indent. The body keeps its own stretch target.
      const bulletText =
        bulletMarkup && line.bulletAdvance !== undefined
          ? `<text x="${line.x.toFixed(2)}" y="${line.baselineY.toFixed(2)}" text-anchor="${line.anchor}" data-bullet="true" xml:space="preserve">${bulletMarkup}</text>`
          : bulletMarkup;
      return `${underlines}${bulletText}<text x="${bodyX.toFixed(2)}" y="${line.baselineY.toFixed(2)}" text-anchor="${line.anchor}"${line.justifyWidth !== undefined && line.bulletAdvance ? ` textLength="${line.justifyWidth.toFixed(2)}" lengthAdjust="spacing"` : stretch} data-paragraph-index="${line.paragraphIndex}" data-line-index="${line.lineIndex}" data-line-start="${line.startScalar}" data-font-size="${line.fontSize.toFixed(2)}" data-line-height="${(line.lineHeight / line.fontSize).toFixed(4)}" data-indent="${line.indent.toFixed(2)}" xml:space="preserve">${spans}</text>`;
    })
    .join('');
  // Paint every background first, so tight line spacing or tall scripts cannot
  // cover glyphs on a preceding line with a later line's highlight.
  return `<g data-office-text-layout="${escape(JSON.stringify(layout.input))}">${backgrounds.join('')}${body}</g>`;
}
