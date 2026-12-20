import type { CSSProperties } from 'react';
import type { DocxBlock, UnderlineStyle } from '@keeco/shared/api/types/office';
type TextFormat = NonNullable<DocxBlock['format']>;

/** Normalize a run underline value to a line style, or undefined when there is
 *  none. `true` is the legacy single alias and `false`/absent means no
 *  underline. */
export function underlineStyle(
  value: boolean | UnderlineStyle | undefined
): UnderlineStyle | undefined {
  if (value === true) return 'single';
  if (!value) return undefined;
  return value;
}

/** Map an OOXML underline style to the closest CSS `text-decoration-style`.
 *  CSS has no dash-dot or thick line styles, so those are approximated; the
 *  stored OOXML value stays exact. */
export function underlineCssStyle(
  style: UnderlineStyle
): 'solid' | 'double' | 'dotted' | 'dashed' | 'wavy' {
  switch (style) {
    case 'double':
      return 'double';
    case 'dotted':
    case 'dotDotDash':
      return 'dotted';
    case 'dashed':
    case 'dotDash':
      return 'dashed';
    case 'wave':
      return 'wavy';
    default:
      return 'solid';
  }
}

function underlinePattern(
  style: 'dotDash' | 'dotDotDash'
): Pick<
  CSSProperties,
  | 'backgroundImage'
  | 'backgroundPosition'
  | 'backgroundRepeat'
  | 'backgroundSize'
  | 'boxDecorationBreak'
  | 'paddingBottom'
> {
  const period = style === 'dotDash' ? 13 : 17;
  const stops =
    style === 'dotDash'
      ? 'currentColor 0 1px, transparent 1px 4px, currentColor 4px 10px, transparent 10px 13px'
      : 'currentColor 0 1px, transparent 1px 4px, currentColor 4px 5px, transparent 5px 8px, currentColor 8px 14px, transparent 14px 17px';
  return {
    backgroundImage: `repeating-linear-gradient(to right, ${stops})`,
    backgroundPosition: 'left 100%',
    backgroundRepeat: 'repeat-x',
    backgroundSize: `${period}px 1px`,
    boxDecorationBreak: 'clone',
    paddingBottom: '3px'
  };
}

function underlineDecorationLines(format: TextFormat, underline: UnderlineStyle | undefined) {
  const lines = [
    underline && underline !== 'dotDash' && underline !== 'dotDotDash' ? 'underline' : '',
    // Double strikethrough is drawn with a custom two-line pattern (below), so
    // only the single strike uses the native line-through decoration.
    format.doubleStrike ? '' : format.strike ? 'line-through' : ''
  ].filter(Boolean);
  return lines.length ? lines.join(' ') : 'none';
}

/** Two parallel line-through rules, centred on the text, standing in for the
 *  single CSS `line-through` when `w:dstrike` is set. */
function doubleStrikePattern(): Pick<
  CSSProperties,
  'backgroundImage' | 'backgroundPosition' | 'backgroundRepeat' | 'backgroundSize'
> {
  return {
    backgroundImage:
      'linear-gradient(to bottom, transparent calc(50% - 2px), currentColor calc(50% - 2px), currentColor calc(50% - 1px), transparent calc(50% - 1px), transparent calc(50% + 1px), currentColor calc(50% + 1px), currentColor calc(50% + 2px), transparent calc(50% + 2px))',
    backgroundRepeat: 'no-repeat',
    backgroundSize: '100% 100%',
    backgroundPosition: '0 0'
  };
}
export type WordFormatChange = TextFormat & {
  start?: number;
  count?: number;
  clearFormatting?: true;
};
const CHARACTER_FIELDS = [
  'bold',
  'italic',
  'underline',
  'underlineColor',
  'strike',
  'doubleStrike',
  'highlight',
  'shading',
  'characterBorder',
  'emphasisMark',
  'verticalAlign',
  'fontSizePt',
  'fontEa',
  'fontLatin',
  'textColor',
  'characterScale',
  'charSpacingPt',
  'outline',
  'shadow',
  'emboss',
  'imprint',
  'positionPt',
  'hidden',
  'kerningPt',
  'caps',
  'smallCaps',
  'specVanish',
  'complexScript'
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
  // `textColor: 'none'` restores `base.textColor`; `shading: 'none'` stays
  // explicit so it overrides any inherited `base.shading` as transparent.
  if (style.textColor === 'none') {
    if (base.textColor !== undefined) current.textColor = base.textColor;
    else delete current.textColor;
  }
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
/** A horizontal paragraph rule's bottom border, in its stored colour when the
 *  paragraph sets one and the surrounding ink otherwise. A `box` border frames
 *  all four edges in `wordParagraphStyle`; this is only the single rule. */
export function wordRuleBorder(format: TextFormat): string | undefined {
  if (format.border !== 'horizontal') return undefined;
  return `1px solid ${format.borderColor ?? 'currentColor'}`;
}

/** A stored zero is an explicit paragraph setting, not a request for UI defaults. */
export function wordParagraphStyle(format: TextFormat): CSSProperties {
  return {
    direction: format.rightToLeft ? 'rtl' : undefined,
    backgroundColor:
      format.paragraphShading && format.paragraphShading !== 'none'
        ? format.paragraphShading
        : undefined,
    textAlign: format.align === 'distribute' ? 'justify' : format.align,
    textAlignLast: format.align === 'distribute' ? 'justify' : undefined,
    textJustify: format.align === 'distribute' ? 'inter-character' : undefined,
    // Fixed spacing (w:spacing w:line with a lineRule) is an absolute point
    // height that overrides the multiple; `exact` clips a taller line while
    // `atLeast` is only a floor, so both map to a pt line height.
    lineHeight:
      format.lineSpacingPt !== undefined
        ? `${format.lineSpacingPt}pt`
        : format.lineSpacingPercent === undefined
          ? undefined
          : format.lineSpacingPercent / 100,
    textIndent:
      format.hangingChars !== undefined
        ? `-${format.hangingChars}em`
        : format.firstLineChars === undefined
          ? undefined
          : `${format.firstLineChars}em`,
    paddingLeft:
      format.leftChars !== undefined
        ? `${format.leftChars}em`
        : format.hangingChars !== undefined
          ? `${format.hangingChars}em`
          : undefined,
    paddingRight: format.rightChars === undefined ? undefined : `${format.rightChars}em`,
    marginTop:
      format.spaceBeforeLines !== undefined
        ? `${format.spaceBeforeLines}em`
        : format.spaceBeforePt === undefined
          ? undefined
          : `${format.spaceBeforePt}pt`,
    marginBottom:
      format.spaceAfterLines !== undefined
        ? `${format.spaceAfterLines}em`
        : format.spaceAfterPt === undefined
          ? undefined
          : `${format.spaceAfterPt}pt`,
    // A boxed paragraph frames all four edges; the horizontal-line border is
    // drawn by each renderer's own bottom rule so it can share the divider.
    ...(format.border === 'box'
      ? { border: `1px solid ${format.borderColor ?? 'currentColor'}` }
      : {}),
    // Pagination controls map to CSS break rules: keep-with-next avoids a break
    // after the paragraph, keep-lines avoids one inside it, and turning off
    // widow control allows a single orphan/widow line where the default is two.
    ...(format.keepNext ? { breakAfter: 'avoid' as const } : {}),
    ...(format.keepLines ? { breakInside: 'avoid' as const } : {}),
    ...(format.widowControl === false ? { orphans: 1, widows: 1 } : {}),
    // w:wordWrap lets a Latin word break mid-word when no better break exists;
    // overflow-wrap:anywhere is the closest native equivalent. Without it the
    // paper lets an unbroken word run past the page margin.
    ...(format.wordWrap ? { overflowWrap: 'anywhere' as const } : {})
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
  const underline = underlineStyle(format.underline);
  // characterScale (w:w) widens/narrows the run; 100% is the implicit default.
  const scale =
    format.characterScale && format.characterScale !== 100 ? format.characterScale / 100 : 1;
  return {
    fontSize: format.fontSizePt
      ? `${format.fontSizePt * (script ? 0.75 : 1) * scale}pt`
      : script
        ? `${0.75 * scale}em`
        : scale !== 1
          ? `${scale}em`
          : undefined,
    fontWeight: format.bold === undefined ? undefined : format.bold ? 700 : 400,
    fontStyle: format.italic === undefined ? undefined : format.italic ? 'italic' : 'normal',
    // Native styles use the same lowered baseline; compound styles use a custom pattern.
    textDecorationLine:
      format.underline === undefined && format.strike === undefined
        ? undefined
        : underlineDecorationLines(format, underline),
    textDecorationStyle:
      underline && underline !== 'dotDash' && underline !== 'dotDotDash'
        ? underlineCssStyle(underline)
        : undefined,
    textDecorationThickness: underline === 'thick' ? '0.12em' : undefined,
    // A coloured underline paints the decoration without recolouring the text.
    textDecorationColor: format.underlineColor,
    textUnderlineOffset: underline ? '3px' : undefined,
    verticalAlign:
      format.verticalAlign === 'superscript'
        ? 'super'
        : format.verticalAlign === 'subscript'
          ? 'sub'
          : format.verticalAlign,
    // Character shading wins over highlight: it is an explicit fill the user
    // picked from the shading palette, while highlight is the named palette.
    ...(underline === 'dotDash' || underline === 'dotDotDash' ? underlinePattern(underline) : {}),
    ...(format.doubleStrike ? doubleStrikePattern() : {}),
    backgroundColor:
      format.shading && format.shading !== 'none'
        ? format.shading
        : format.highlight
          ? WORD_HIGHLIGHT_COLORS[format.highlight]
          : undefined,
    // `none` clears the explicit color so the run inherits the paragraph color.
    color: format.textColor === 'none' ? undefined : format.textColor,
    letterSpacing: format.charSpacingPt === undefined ? undefined : `${format.charSpacingPt}pt`,
    // Character border draws a box around each run; the document stores only
    // the presence, so a single 1px solid line in the text colour stands in.
    outline: format.characterBorder ? '1px solid currentColor' : undefined,
    outlineOffset: format.characterBorder ? '1px' : undefined,
    // 着重号 draws a dot under each character; CSS text-emphasis is the closest
    // native equivalent and does not disturb the text baseline.
    textEmphasis: format.emphasisMark ? 'dot' : undefined,
    // Word character effects. Hollow text keeps its stroke in the current color
    // while the fill goes transparent; emboss/imprint approximate the raised
    // and engraved look with a light/dark shadow pair.
    ...(format.outline
      ? {
          WebkitTextFillColor: 'transparent',
          WebkitTextStrokeWidth: '1px',
          WebkitTextStrokeColor: 'currentColor'
        }
      : {}),
    textShadow: format.imprint
      ? '1px 1px 0 white, -1px -1px 0 gray'
      : format.emboss
        ? '-1px -1px 0 white, 1px 1px 0 gray'
        : format.shadow
          ? '1px 1px 1px gray'
          : undefined,
    // A raised/lowered baseline is a vertical shift; positive raises the run.
    ...(format.positionPt ? { position: 'relative' as const, top: `${-format.positionPt}pt` } : {}),
    // Hidden text stays editable: dim it and mark it dotted instead of removing
    // it, so the author can still find and unhide it in the editor.
    ...(format.hidden
      ? {
          opacity: 0.5,
          textDecorationLine: 'underline',
          textDecorationStyle: 'dotted' as const
        }
      : {}),
    // Pair kerning is on when a threshold is set; the browser applies it for us.
    fontKerning: format.kerningPt && format.kerningPt > 0 ? 'normal' : undefined,
    textTransform: format.caps ? 'uppercase' : undefined,
    fontVariant: format.smallCaps ? 'small-caps' : undefined,
    // A right-to-left run lays its own text out RTL without reordering the
    // surrounding left-to-right paragraph.
    ...(format.rtl ? { direction: 'rtl' as const, unicodeBidi: 'embed' as const } : {}),
    fontFamily: wordFontFamily(format)
  };
}

export type WordTextRange = { start: number; count: number };

/** Built-in Word styles whose display name differs from the stored styleId. */
const WORD_STYLE_LABELS: Record<string, string> = {
  Normal: '正文',
  Title: '标题',
  Heading1: '标题 1',
  Heading2: '标题 2',
  Heading3: '标题 3'
};

/** Fallback gallery when the document declares no styles of its own. */
const WORD_STYLE_FALLBACK: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'Normal', name: '正文' },
  { id: 'Title', name: '标题' },
  { id: 'Heading1', name: '标题 1' },
  { id: 'Heading2', name: '标题 2' },
  { id: 'Heading3', name: '标题 3' }
];

/** List styles the engine can always add, whether or not the document lists them. */
const WORD_LIST_STYLES: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'ListBullet', name: '项目符号列表' },
  { id: 'ListNumber', name: '编号列表' }
];

/** The display label for a style: its built-in name, else the declared name. */
export function wordStyleLabel(id: string, name?: string): string {
  return WORD_STYLE_LABELS[id] ?? name ?? id;
}

/**
 * The paragraph styles to offer, in one place so the gallery and the dropdown
 * cannot drift. Only styles the document declares are listed — applying an
 * unknown name throws — plus the list styles, which ensureDocxStyles can add.
 */
export function wordStyleChoices(
  styles: ReadonlyArray<{ id: string; name: string }> = []
): Array<{ id: string; label: string }> {
  const source = styles.length ? styles : WORD_STYLE_FALLBACK;
  const seen = new Set<string>();
  return [...source, ...WORD_LIST_STYLES]
    .filter((style) => {
      if (!style.id || seen.has(style.id)) return false;
      seen.add(style.id);
      return true;
    })
    .map((style) => ({ id: style.id, label: WORD_STYLE_LABELS[style.id] ?? style.name }));
}
