import type { CSSProperties } from 'react';
import type { DocxBlock } from '@keeco/shared/api/types/office';
type TextFormat = NonNullable<DocxBlock['format']>;
export type WordFormatChange = TextFormat & {
  start?: number;
  count?: number;
  clearFormatting?: true;
};
const CHARACTER_FIELDS = [
  'bold',
  'italic',
  'underline',
  'strike',
  'highlight',
  'shading',
  'verticalAlign',
  'fontSizePt',
  'fontEa',
  'fontLatin',
  'textColor',
  'characterScale',
  'charSpacingPt'
] as const;
export function applyWordFormatChange(
  current: TextFormat,
  change: WordFormatChange,
  base: TextFormat
) {
  if (change.clearFormatting) {
    for (const key of CHARACTER_FIELDS) delete current[key];
    for (const key of CHARACTER_FIELDS)
      if (base[key] !== undefined) Object.assign(current, { [key]: base[key] });
  }
  const { start: _start, count: _count, clearFormatting: _clear, ...style } = change;
  Object.assign(current, style);
}
const EAST_ASIAN_FONT_FALLBACKS: Record<string, string[]> = {
  宋体: ['Songti SC', 'SimSun'],
  黑体: ['Heiti SC', 'SimHei'],
  楷体: ['Kaiti SC', 'KaiTi'],
  仿宋: ['FangSong', 'STFangsong'],
  微软雅黑: ['Microsoft YaHei', 'PingFang SC']
};
export function wordFontFamily(format: TextFormat): string {
  const latin = format.fontLatin ? [format.fontLatin] : ['Calibri', 'Arial'];
  const eastAsian = format.fontEa
    ? (EAST_ASIAN_FONT_FALLBACKS[format.fontEa] ?? [format.fontEa])
    : ['Songti SC', 'SimSun'];
  return [...latin, ...eastAsian].map((font) => JSON.stringify(font)).join(', ') + ', serif';
}
/** A stored zero is an explicit paragraph setting, not a request for UI defaults. */
export function wordParagraphStyle(format: TextFormat): CSSProperties {
  return {
    textAlign: format.align === 'distribute' ? 'justify' : format.align,
    textAlignLast: format.align === 'distribute' ? 'justify' : undefined,
    textJustify: format.align === 'distribute' ? 'inter-character' : undefined,
    lineHeight:
      format.lineSpacingPercent === undefined ? undefined : format.lineSpacingPercent / 100,
    textIndent: format.firstLineChars === undefined ? undefined : `${format.firstLineChars}em`,
    paddingLeft: format.leftChars === undefined ? undefined : `${format.leftChars}em`,
    marginTop: format.spaceBeforePt === undefined ? undefined : `${format.spaceBeforePt}pt`,
    marginBottom: format.spaceAfterPt === undefined ? undefined : `${format.spaceAfterPt}pt`
  };
}
export const WORD_HIGHLIGHT_COLORS: Record<string, string> = {
  none: 'transparent',
  black: '#000000',
  blue: '#0000ff',
  cyan: '#00ffff',
  green: '#00ff00',
  magenta: '#ff00ff',
  red: '#ff0000',
  yellow: '#ffff00',
  white: '#ffffff',
  darkBlue: '#000080',
  darkCyan: '#008080',
  darkGreen: '#008000',
  darkMagenta: '#800080',
  darkRed: '#800000',
  darkYellow: '#808000',
  darkGray: '#808080',
  lightGray: '#c0c0c0'
};
export function wordTextStyle(format: TextFormat): CSSProperties {
  const script = format.verticalAlign === 'superscript' || format.verticalAlign === 'subscript';
  return {
    fontSize: format.fontSizePt
      ? `${format.fontSizePt * (script ? 0.75 : 1)}pt`
      : script
        ? '0.75em'
        : undefined,
    fontWeight: format.bold === undefined ? undefined : format.bold ? 700 : 400,
    fontStyle: format.italic === undefined ? undefined : format.italic ? 'italic' : 'normal',
    textDecoration:
      format.underline === undefined && format.strike === undefined
        ? undefined
        : [format.underline ? 'underline' : '', format.strike ? 'line-through' : '']
            .filter(Boolean)
            .join(' ') || 'none',
    verticalAlign:
      format.verticalAlign === 'superscript'
        ? 'super'
        : format.verticalAlign === 'subscript'
          ? 'sub'
          : format.verticalAlign,
    // Character shading wins over highlight: it is an explicit fill the user
    // picked from the shading palette, while highlight is the named palette.
    backgroundColor: format.shading
      ? format.shading
      : format.highlight
        ? WORD_HIGHLIGHT_COLORS[format.highlight]
        : undefined,
    color: format.textColor,
    letterSpacing: format.charSpacingPt === undefined ? undefined : `${format.charSpacingPt}pt`,
    fontFamily: wordFontFamily(format)
  };
}

export type WordTextRange = { start: number; count: number };
