import { OFFICE_THEME_VARIANTS } from './theme-variants.js';
import { wrapParagraph } from './text-layout.js';
import { attr, parseXml } from './xml.js';

export function usesBriefingTheme(parts: Map<string, Uint8Array>): boolean {
  const theme = parts.get('ppt/theme/theme1.xml');
  if (!theme || !parts.has('ppt/tableStyles.xml')) return false;
  const name = attr(parseXml(theme), 'name');
  return OFFICE_THEME_VARIANTS.briefing.some(
    (variant) => variant.name === name || (variant.legacy && `${variant.name} Theme` === name)
  );
}

/** Only elevate an isolated measure. Embedded quantities, dates and prose stay in context. */
export function isStandaloneValue(text: string): boolean {
  if (text.length > 36) return false;
  return /^[+−-]?[¥￥$€£]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:[%％‰]|[a-zA-Z]{1,4}|[万亿千百]?(?:人次|人|次|件|元|吨|台|份|家|单|套|天|周|个月|小时|分钟|秒|米|公里|倍|个|项|户|笔|页|点))?$/u.test(
    text.trim()
  );
}

export interface SlideLine {
  text: string;
  fontSizePt: number;
  bold?: boolean;
  accent?: boolean;
}

export function wrappedLines(
  text: string,
  fontSizePt: number,
  width: number,
  bold = false
): string[][] {
  return wrapParagraph(
    { runs: [{ text, fontSizePt, bold }], align: 'left', level: 0 },
    width / 9525 - 20
  );
}

/** A short trailing line often reduces to a lone unit in Office's narrower font metrics. */
export function fitBriefingLine(line: SlideLine, width: number): SlideLine {
  if (line.text.length > 120 || line.fontSizePt <= 17) return line;
  const wrap = (size: number) => wrappedLines(line.text, size, width, line.bold);
  const original = wrap(line.fontSizePt);
  if (original.length < 2 || original.at(-1)!.join('').trim().length > 3) return line;
  for (let size = line.fontSizePt - 1; size >= Math.max(17, line.fontSizePt - 3); size--) {
    if (wrap(size).length < original.length) return { ...line, fontSizePt: size };
  }
  return line;
}

export function briefingBody(
  layout: string,
  lines: string[],
  slot: number,
  size: number
): SlideLine[] | undefined {
  switch (layout) {
    case 'bullets':
      return lines.map((text, index) =>
        index === 0 && lines.length <= 4
          ? {
              text,
              fontSizePt: isStandaloneValue(text) ? 42 : lines.length === 1 ? 28 : 24,
              bold: true,
              accent: true
            }
          : { text, fontSizePt: lines.length <= 4 ? 20 : size }
      );
    case 'comparison':
    case 'columns':
      return lines.map((text, index) => {
        if (index < 2 && isStandaloneValue(text))
          return { text, fontSizePt: 40, bold: true, accent: true };
        return index === 0
          ? { text, fontSizePt: 23, bold: true, accent: !isStandaloneValue(lines[1] ?? '') }
          : { text, fontSizePt: size };
      });
    case 'steps':
    case 'decision':
      return lines.map((text, index) =>
        index === 0
          ? {
              text,
              fontSizePt: layout === 'decision' && slot === 0 ? 26 : 21,
              bold: true,
              accent: layout === 'steps' || slot === 0
            }
          : { text, fontSizePt: size }
      );
  }
}
