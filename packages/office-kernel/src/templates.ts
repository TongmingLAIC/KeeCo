import type { CanvasHeadline } from './drawing.js';
import { swimlaneShapes, swimlaneFrame } from './swimlane.js';
import {
  isRelationshipDiagram,
  relationshipShapes,
  relationshipLayouts
} from './relationship-diagrams.js';
import { branchConnector } from './branch-connector.js';
import { utf8Encode } from './bytes.js';
import { OfficeError } from './protocol.js';
import { wrapParagraph } from './render-tree.js';

// Enterprise theme model aligned with OOXML/WPS themes: a full 12-slot color
// scheme, a major/minor font pair and an effect profile (gradients, shadows).
// Slides reference theme slots via schemeClr instead of hard-coded srgbClr, so
// applyTheme re-skins a deck by replacing the theme parts, not by rewriting
// every shape color. The flat ink/accent/paper/soft/muted fields are the
// semantic slots used by templates and previews; they fold into the scheme as
// ink=dk1, muted=dk2, paper=lt2, soft=accent2, accent=accent1.
export interface ThemeScheme {
  dk1: string;
  lt1: string;
  dk2: string;
  lt2: string;
  accent1: string;
  accent2: string;
  accent3: string;
  accent4: string;
  accent5: string;
  accent6: string;
  hlink: string;
  folHlink: string;
}
export interface ThemeFonts {
  majorLatin: string;
  majorEa: string;
  minorLatin: string;
  minorEa: string;
}
export interface ThemeEffects {
  /** Cover edge/decoration gradient stops, expressed as scheme slot names. */
  coverGradient?: [string, string];
  /** Effect style 3 carries a soft shadow so cards lift off the background. */
  shadow?: boolean;
}
export interface DeckThemeDefinition {
  label: string;
  ink: string;
  accent: string;
  paper: string;
  soft: string;
  muted: string;
  scheme: ThemeScheme;
  fonts: ThemeFonts;
  effects: ThemeEffects;
}

export const SEMANTIC_SLOTS = {
  ink: 'dk1',
  muted: 'dk2',
  paper: 'lt2',
  soft: 'accent2',
  accent: 'accent1'
} as const;
export type SemanticSlot = keyof typeof SEMANTIC_SLOTS;

type ThemeSeed = Omit<DeckThemeDefinition, 'scheme'> & {
  extra: [string, string, string, string];
};

const theme = (seed: ThemeSeed): DeckThemeDefinition => ({
  ...seed,
  scheme: {
    dk1: seed.ink,
    lt1: 'FFFFFF',
    dk2: seed.muted,
    lt2: seed.paper,
    accent1: seed.accent,
    accent2: seed.soft,
    accent3: seed.extra[0],
    accent4: seed.extra[1],
    accent5: seed.extra[2],
    accent6: seed.extra[3],
    hlink: seed.accent,
    folHlink: seed.muted
  }
});

// Palette hex values stay globally unique across all slots of all themes so the
// legacy srgbClr remap in applyTheme stays unambiguous.
export const DECK_THEMES = {
  business: theme({
    label: '简约商务',
    ink: '19344B',
    accent: '396FC5',
    paper: 'FFFFFF',
    soft: 'EEF3FA',
    muted: '5E7288',
    extra: ['74A3D8', '2B5D8C', '8AB0DC', 'D9A441'],
    fonts: {
      majorLatin: 'Arial',
      majorEa: '微软雅黑',
      minorLatin: 'Calibri',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: true }
  }),
  training: theme({
    label: '培训讲义',
    ink: '214A43',
    accent: '368476',
    paper: 'FCFAF5',
    soft: 'EAF1EA',
    muted: '63766A',
    extra: ['6FAE9C', '245F53', '88BFB0', 'D89C4A'],
    fonts: {
      majorLatin: 'Georgia',
      majorEa: '微软雅黑',
      minorLatin: 'Calibri',
      minorEa: '微软雅黑'
    },
    effects: { shadow: true }
  }),
  report: theme({
    label: '项目汇报',
    ink: '202B46',
    accent: '327E99',
    paper: 'F8FAFD',
    soft: 'E7EEF6',
    muted: '64758E',
    extra: ['63A8C2', '275D73', '93BFD1', 'C0392B'],
    fonts: {
      majorLatin: 'Arial',
      majorEa: '微软雅黑',
      minorLatin: 'Calibri',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: true }
  }),
  tech: theme({
    label: '科技紫',
    ink: '141433',
    accent: '6C5CE7',
    paper: 'FFFFFF',
    soft: 'F0EEFC',
    muted: '6B6A8F',
    extra: ['A29BFE', '4834B8', '00CEC9', 'FD79A8'],
    fonts: {
      majorLatin: 'Segoe UI',
      majorEa: '微软雅黑',
      minorLatin: 'Segoe UI',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent4', 'dk1'], shadow: true }
  }),
  vibrant: theme({
    label: '活力暖橙',
    ink: '5C2E0D',
    accent: 'E8590C',
    paper: 'FFFDF8',
    soft: 'FFF0E0',
    muted: '8A6A55',
    extra: ['F4A261', 'B23A0A', 'FFD166', '8E44AD'],
    fonts: {
      majorLatin: 'Verdana',
      majorEa: '微软雅黑',
      minorLatin: 'Verdana',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: false }
  }),
  finance: theme({
    label: '稳健墨绿',
    ink: '1F3325',
    accent: '2F9E44',
    paper: 'FFFFFF',
    soft: 'E6F4EA',
    muted: '5E7A64',
    extra: ['66BB6A', '1E7A34', 'A5D6A7', 'C9A227'],
    fonts: {
      majorLatin: 'Times New Roman',
      majorEa: '宋体',
      minorLatin: 'Arial',
      minorEa: '微软雅黑'
    },
    effects: { shadow: true }
  }),
  government: theme({
    label: '政务庄重',
    ink: '33201C',
    accent: 'AF1E2D',
    paper: 'FFFCF8',
    soft: 'F7E9E6',
    muted: '7A5F58',
    extra: ['D4A017', '7A1220', 'E8C07A', '4A6FA5'],
    fonts: {
      majorLatin: 'Times New Roman',
      majorEa: '宋体',
      minorLatin: 'Arial',
      minorEa: '宋体'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: false }
  }),
  medical: theme({
    label: '医疗健康',
    ink: '123F4B',
    accent: '1590A8',
    paper: 'F9FDFE',
    soft: 'E2F4F7',
    muted: '5F7E86',
    extra: ['6FC2CE', '0E5F6E', 'A8DEE6', '4CAF7D'],
    fonts: {
      majorLatin: 'Segoe UI',
      majorEa: '微软雅黑',
      minorLatin: 'Segoe UI',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: true }
  }),
  education: theme({
    label: '教育学堂',
    ink: '27364B',
    accent: '2D6CDF',
    paper: 'FDFCF8',
    soft: 'E9EFFA',
    muted: '5F6C82',
    extra: ['F2A33C', '1E4FA3', '8FB7F0', '4CAF7D'],
    fonts: {
      majorLatin: 'Trebuchet MS',
      majorEa: '微软雅黑',
      minorLatin: 'Calibri',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: false }
  }),
  legal: theme({
    label: '法务严谨',
    ink: '2B2F36',
    accent: '3E5C76',
    paper: 'FFFFFF',
    soft: 'EAEEF2',
    muted: '63696F',
    extra: ['84A0B8', '27415A', 'B9C6D2', '8C6A3F'],
    fonts: {
      majorLatin: 'Georgia',
      majorEa: '微软雅黑',
      minorLatin: 'Georgia',
      minorEa: '微软雅黑'
    },
    effects: { shadow: false }
  }),
  industrial: theme({
    label: '智能制造',
    ink: '22262B',
    accent: 'DB7A18',
    paper: 'FBFAF8',
    soft: 'F5EDE2',
    muted: '6E6A63',
    extra: ['9AA5B1', 'A3590D', 'E8CFA8', '3E7CB1'],
    fonts: {
      majorLatin: 'Segoe UI',
      majorEa: '微软雅黑',
      minorLatin: 'Segoe UI',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent1', 'dk1'], shadow: true }
  }),
  luxury: theme({
    label: '轻奢雅金',
    ink: '23201C',
    accent: '9C7C3C',
    paper: 'FFFEF9',
    soft: 'F4EDDE',
    muted: '7A6F5C',
    extra: ['C7A45C', '6B5527', 'E4D3A8', '3F3A33'],
    fonts: {
      majorLatin: 'Palatino Linotype',
      majorEa: '楷体',
      minorLatin: 'Georgia',
      minorEa: '微软雅黑'
    },
    effects: { coverGradient: ['accent4', 'dk1'], shadow: true }
  })
} satisfies Record<string, DeckThemeDefinition>;
export type DeckTheme = keyof typeof DECK_THEMES;

export type ThemeColorOverrides = Partial<{
  ink: string;
  accent: string;
  paper: string;
  soft: string;
  muted: string;
  accent3: string;
  accent4: string;
  accent5: string;
  accent6: string;
}>;

/** Derive a theme variant with brand-color overrides; semantic slots fold into
 * their scheme slots (ink=dk1, muted=dk2, paper=lt2, soft=accent2, accent=accent1). */
export function themeWithColors(
  base: DeckThemeDefinition,
  colors: ThemeColorOverrides
): DeckThemeDefinition {
  const next: DeckThemeDefinition = { ...base, scheme: { ...base.scheme } };
  const hex = (value: string) => value.replace(/^#/, '').toUpperCase();
  for (const [slot, raw] of Object.entries(colors)) {
    if (!raw) continue;
    const value = hex(raw);
    const semantic = SEMANTIC_SLOTS[slot as SemanticSlot];
    if (semantic) {
      next[slot as SemanticSlot] = value;
      next.scheme[semantic] = value;
    } else {
      next.scheme[slot as 'accent3'] = value;
    }
  }
  if (colors.accent) next.scheme.hlink = colors.accent;
  if (colors.muted) next.scheme.folHlink = colors.muted;
  return next;
}

/** Derive a theme variant with font overrides; omitted typefaces keep the base. */
export function themeWithFonts(
  base: DeckThemeDefinition,
  fonts: Partial<{ [K in keyof ThemeFonts]: ThemeFonts[K] | undefined }>
): DeckThemeDefinition {
  const merged = { ...base.fonts };
  for (const [key, value] of Object.entries(fonts)) {
    if (value !== undefined) merged[key as keyof ThemeFonts] = value;
  }
  return { ...base, fonts: merged };
}

/** Every theme hex value, for preview palettes and legacy remap coverage. */
export function themePaletteHex(theme: DeckThemeDefinition): string[] {
  return [
    ...Object.values(theme.scheme),
    theme.ink,
    theme.accent,
    theme.paper,
    theme.soft,
    theme.muted
  ];
}

const slotXml = (slot: string, color: string) =>
  `<a:${slot}><a:srgbClr val="${color}"/></a:${slot}>`;
const phClr = (transforms: string) => `<a:schemeClr val="phClr">${transforms}</a:schemeClr>`;

// Full OOXML theme part generated from the theme definition. The fmtScheme
// carries the theme's effect personality: gradient fill styles for every
// profile and a soft shadow in effect style 3 when the theme declares one.
export function themeXml(theme: DeckThemeDefinition): Uint8Array {
  const scheme = Object.entries(theme.scheme)
    .map(([slot, color]) => slotXml(slot, color))
    .join('');
  const fonts = theme.fonts;
  const fontGroup = (kind: 'major' | 'minor', latin: string, ea: string) => {
    const scripts =
      ea === ''
        ? ''
        : `<a:font script="Hans" typeface="${escape(ea === 'PingFang SC' ? 'Microsoft YaHei' : ea)}"/><a:font script="Hant" typeface="${escape(ea === 'PingFang SC' ? 'PingFang TC' : ea)}"/>`;
    return `<a:${kind}Font><a:latin typeface="${escape(latin)}"/><a:ea typeface="${escape(ea)}"/><a:cs typeface=""/>${scripts}</a:${kind}Font>`;
  };
  const gradient = (transforms: string) =>
    `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0">${phClr(transforms)}</a:gs><a:gs pos="100000">${phClr(transforms)}</a:gs></a:gsLst><a:lin ang="5400000" scaled="1"/></a:gradFill>`;
  const shadow = `<a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="35000"/></a:srgbClr></a:outerShdw>`;
  const fillStyles = theme.effects.coverGradient
    ? `<a:solidFill>${phClr('')}</a:solidFill>${gradient('<a:lumMod val="70000"/><a:lumOff val="30000"/>')}<a:solidFill>${phClr('<a:lumMod val="15000"/><a:lumOff val="85000"/>')}</a:solidFill>`
    : `<a:solidFill>${phClr('')}</a:solidFill><a:solidFill>${phClr('<a:lumMod val="95000"/><a:satMod val="105000"/>')}</a:solidFill><a:solidFill>${phClr('<a:lumMod val="15000"/><a:lumOff val="85000"/>')}</a:solidFill>`;
  const effectStyles = theme.effects.shadow
    ? `<a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst>${shadow}</a:effectLst></a:effectStyle>`
    : `<a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>`;
  const solidBg = (transforms: string) => `<a:solidFill>${phClr(transforms)}</a:solidFill>`;
  return utf8Encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${escape(theme.label)} Theme"><a:themeElements><a:clrScheme name="${escape(theme.label)}">${scheme}</a:clrScheme><a:fontScheme name="${escape(theme.label)}">${fontGroup('major', fonts.majorLatin, fonts.majorEa)}${fontGroup('minor', fonts.minorLatin, fonts.minorEa)}</a:fontScheme><a:fmtScheme name="${escape(theme.label)}"><a:fillStyleLst>${fillStyles}</a:fillStyleLst><a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill>${phClr('<a:lumMod val="75000"/><a:satMod val="105000"/>')}</a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill>${phClr('')}</a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill>${phClr('')}</a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst>${effectStyles}</a:effectStyleLst><a:bgFillStyleLst>${solidBg('')}${solidBg('<a:lumMod val="95000"/><a:satMod val="105000"/>')}${gradient('<a:lumMod val="85000"/><a:lumOff val="15000"/>')}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
  );
}
export const SLIDE_LAYOUTS = [
  'cover',
  'hero',
  'agenda',
  'bullets',
  'columns',
  'comparison',
  'steps',
  'timeline',
  'metrics',
  'matrix',
  'dashboard',
  'section',
  'quote',
  'table',
  'picture',
  'data',
  'end',
  'case-study',
  'decision',
  'branch',
  'architecture',
  'pipeline',
  'cycle',
  'exhibit',
  'swimlane',
  'canvas',
  'figure'
] as const;
export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];
export const isDeckTheme = (value: unknown): value is DeckTheme =>
  typeof value === 'string' && Object.hasOwn(DECK_THEMES, value);
export const isSlideLayout = (value: unknown): value is SlideLayout =>
  SLIDE_LAYOUTS.includes(value as SlideLayout);

/** Preferred compositions for small sets; larger sets use measured card grids. */
const PREFERRED_LAYOUT_ITEMS: Partial<Record<SlideLayout, number>> = {
  steps: 4,
  timeline: 5,
  metrics: 4,
  matrix: 4,
  dashboard: 6,
  table: 5
};

/** Text flows use the actual text boxes; these are not fixed-card layouts. */
export const FLOW_LAYOUTS: readonly SlideLayout[] = [
  'cover',
  'hero',
  'agenda',
  'bullets',
  'columns',
  'comparison',
  'section',
  'quote',
  'end'
];

function textHeight(lines: string[], size: number, width: number, bold = false): number {
  return lines.reduce(
    (sum, text) =>
      sum +
      text.split('\n').reduce((height, segment) => {
        // Use the preview's wrapping algorithm, with explicit fallback metrics;
        // never reuse embedded fonts from a previously rendered document.
        const wrapped = wrapParagraph(
          {
            runs: [{ text: segment, fontSizePt: size, bold }],
            align: 'left',
            level: 0
          },
          width,
          []
        );
        return height + wrapped.length * size * 1.6;
      }, 0) +
      11,
    0
  );
}

/** Column-major reading order; choose columns from measured text at a readable size. */
function agendaGeometry(lines: string[]) {
  for (const columns of [1, 2]) {
    const rows = Math.ceil(lines.length / columns);
    const columnWidth = (832 - (columns - 1) * 24) / columns;
    const bodyWidth = columnWidth - 76;
    const heights = Array.from({ length: rows }, (_, row) =>
      Math.max(
        42,
        ...Array.from(
          { length: columns },
          (_, col) => textHeight([lines[col * rows + row] ?? ''], 17, bodyWidth - 16) + 4
        )
      )
    );
    if (heights.reduce((sum, height) => sum + height, 0) + Math.max(0, rows - 1) * 8 <= 326)
      return { rows, columnWidth, bodyWidth, heights };
  }
  throw new OfficeError(
    'operationInvalid',
    `agenda 版式的 ${lines.length} 条目录在 17pt 字号和双栏正文区域内放不下；请调整目录分组或将未生成的大纲拆为两页，不能只减少每条中的少量文字。文档未保存。`
  );
}

const escape = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

// Native, editable DrawingML. No screenshots, external fonts or rendering service.
// Layout bounds reject overfull plans instead of silently dropping user content.
// Colors are emitted as schemeClr theme references (never literal srgbClr), and
// text uses the theme's major/minor font pair, so theme swaps stay semantic.
export function themedSlideXml(
  title: string,
  bullets: string[],
  theme: DeckTheme,
  layout: SlideLayout,
  width = 9144000,
  height = 5143500,
  headline?: CanvasHeadline
): Uint8Array {
  if (!isDeckTheme(theme) || !isSlideLayout(layout))
    throw new OfficeError('operationInvalid', 'Unknown presentation theme or layout.');
  if (layout === 'exhibit')
    throw new OfficeError(
      'operationInvalid',
      '图文证据页需要带图片与图表占位符的主题。请查看当前文稿实际版式。'
    );
  const preferred = PREFERRED_LAYOUT_ITEMS[layout];
  const p = DECK_THEMES[theme];
  const slotColor = (slot: string) => `<a:schemeClr val="${slot}"/>`;
  const emuX = (n: number) => Math.round((n * width) / 960);
  const emuY = (n: number) => Math.round((n * height) / 540);
  let id = 1;
  const shapes: string[] = [];
  const shape = (
    name: string,
    x: number,
    y: number,
    w: number,
    h: number,
    lines: string[],
    slot: string = 'dk1',
    size = 18,
    fillSlot?: string,
    bold = false,
    fontKind: 'major' | 'minor' = bold ? 'major' : 'minor',
    preset = 'rect',
    rightInset = 0
  ) => {
    const estimatedHeight = () => textHeight(lines, size, w - rightInset, bold);
    while (size > 11 && estimatedHeight() > h) size--;
    if (lines.length && estimatedHeight() > h)
      throw new OfficeError(
        'operationInvalid',
        `${layout} 版式的 ${name} 文本框（${w}×${h}）无法容纳 ${lines.length} 段正文：在 ${size}pt 字号下预计高度 ${Math.ceil(estimatedHeight())}，超过可用高度 ${h}。请调整版式或未生成的大纲，保留全部内容后重试；文档未保存。`
      );
    const latin = fontKind === 'major' ? p.fonts.majorLatin : p.fonts.minorLatin;
    const ea = fontKind === 'major' ? p.fonts.majorEa : p.fonts.minorEa;
    const text = lines.length
      ? `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="${emuX(rightInset)}" bIns="0" anchor="t"/><a:lstStyle/>${lines.map((line) => `<a:p><a:pPr><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:spcAft><a:spcPts val="800"/></a:spcAft></a:pPr><a:r><a:rPr lang="zh-CN" sz="${Math.round(size * 100 * Math.min(width / 9144000, height / 5143500))}" b="${bold ? 1 : 0}"><a:solidFill>${slotColor(slot)}</a:solidFill><a:latin typeface="${escape(latin)}"/><a:ea typeface="${escape(ea)}"/></a:rPr><a:t>${escape(line)}</a:t></a:r></a:p>`).join('')}</p:txBody>`
      : '';
    const fill = fillSlot ? `<a:solidFill>${slotColor(fillSlot)}</a:solidFill>` : '<a:noFill/>';
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${++id}" name="${escape(name)}"/><p:cNvSpPr txBox="${lines.length ? 1 : 0}"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emuX(x)}" y="${emuY(y)}"/><a:ext cx="${emuX(w)}" cy="${emuY(h)}"/></a:xfrm><a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></p:spPr>${text}</p:sp>`
    );
  };
  const gradientShape = (
    name: string,
    x: number,
    y: number,
    w: number,
    h: number,
    from: string,
    to: string,
    angleDeg = 0
  ) => {
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${++id}" name="${escape(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emuX(x)}" y="${emuY(y)}"/><a:ext cx="${emuX(w)}" cy="${emuY(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0">${slotColor(from)}</a:gs><a:gs pos="100000">${slotColor(to)}</a:gs></a:gsLst><a:lin ang="${Math.round(angleDeg * 60000)}" scaled="1"/></a:gradFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
    );
  };
  const table = (x: number, y: number, w: number, h: number, rows: string[]) => {
    const parsed = rows.map((line) => line.split('|').map((cell) => cell.trim()));
    const columns = Math.max(1, ...parsed.map((cells) => cells.length));
    for (const [row, cells] of parsed.entries())
      for (const [column, value] of cells.entries())
        if (textHeight([value], 14, w / columns - 20) > h / parsed.length - 12)
          throw new OfficeError(
            'operationInvalid',
            `table 版式第 ${row + 1} 行、第 ${column + 1} 列的正文超出单元格可用空间；请调整列数或将未生成的大纲拆页，文档未保存。`
          );
    const columnWidth = Math.floor(emuX(w) / columns);
    const rowHeight = Math.floor(emuY(h) / Math.max(1, parsed.length));
    const grid = Array.from({ length: columns }, () => `<a:gridCol w="${columnWidth}"/>`).join('');
    const body = parsed
      .map(
        (cells, rowIndex) =>
          `<a:tr h="${rowHeight}">${Array.from({ length: columns }, (_, columnIndex) => {
            const value = cells[columnIndex] ?? '';
            const head = rowIndex === 0;
            return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1400" b="${head ? 1 : 0}"><a:solidFill>${slotColor(head ? 'lt1' : 'dk1')}</a:solidFill><a:latin typeface="${escape(head ? p.fonts.majorLatin : p.fonts.minorLatin)}"/><a:ea typeface="${escape(head ? p.fonts.majorEa : p.fonts.minorEa)}"/></a:rPr><a:t>${escape(value)}</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill>${slotColor(head ? 'accent1' : rowIndex % 2 ? 'accent2' : 'lt1')}</a:solidFill></a:tcPr></a:tc>`;
          }).join('')}</a:tr>`
      )
      .join('');
    shapes.push(
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${++id}" name="Table ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emuX(x)}" y="${emuY(y)}"/><a:ext cx="${emuX(w)}" cy="${emuY(h)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}</a:tableStyleId></a:tblPr><a:tblGrid>${grid}</a:tblGrid>${body}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
    );
  };
  const cover = layout === 'cover';
  const hero = layout === 'hero';
  const section = layout === 'section';
  const quote = layout === 'quote';
  const end = layout === 'end';
  // Title stays the first element for existing inspection/editor consumers.
  if (section) {
    shape('Title 1', 64, 280, 832, 94, [title], 'dk1', 34, undefined, true);
    shape(
      'Index 1',
      64,
      168,
      120,
      96,
      bullets.length === 1 && /^\d{1,2}$/.test(bullets[0]!) ? [bullets[0]!] : [],
      'accent1',
      44,
      undefined,
      true
    );
    shape('Rule', 64, 398, 832, 3, [], 'accent1', 18, 'accent1');
    if (!(bullets.length === 1 && /^\d{1,2}$/.test(bullets[0]!)))
      shape('Body 2', 64, 420, 832, 84, bullets, 'dk2', 16);
  } else if (layout === 'figure') {
    shape('Title 1', 56, 175, 450, 162, [title], 'dk1', 64, undefined, true, 'major');
    shape('Body 2', 545, 198, 350, 176, bullets, 'dk2', 19);
  } else if (quote) {
    // Title text stays exactly as provided; quote marks are a decoration.
    shape('Title 1', 96, 150, 768, 240, [title], 'dk1', 28, undefined, false, 'major');
    shape('QuoteMark', 72, 96, 48, 48, ['“'], 'accent1', 40, undefined, true);
    shape('Rule', 96, 414, 96, 4, [], 'accent1', 18, 'accent1');
    shape('Body 2', 96, 438, 768, 48, bullets.length ? bullets : [''], 'dk2', 15);
  } else if (end) {
    shape('Title 1', 64, 200, 832, 120, [title], 'dk1', 40, undefined, true);
    shape('Rule', 64, 344, 832, 3, [], 'accent1', 18, 'accent1');
    shape('Body 2', 64, 368, 832, 60, bullets.length ? bullets : [''], 'dk2', 16);
  } else {
    if (headline && layout === 'canvas') {
      shape(
        'Title 1',
        headline.x * 9.6,
        headline.y * 5.4,
        headline.w * 9.6,
        headline.h * 5.4,
        [title],
        'dk1',
        headline.size,
        undefined,
        true
      );
    } else
      shape(
        'Title 1',
        64,
        cover ? 94 : hero ? 94 : 42,
        hero ? 470 : 832,
        cover ? 226 : hero ? 188 : 94,
        [title],
        cover ? 'lt1' : 'dk1',
        cover ? 36 : hero ? 34 : 29,
        undefined,
        true
      );
    if (cover) {
      shape('Body 2', 68, 338, 772, 156, bullets.length ? bullets : [''], 'lt1', 16);
      shape('Accent', 64, 61, 68, 5, [], 'accent1', 18, 'accent1');
      if (p.effects.coverGradient)
        gradientShape(
          'Edge',
          926,
          0,
          34,
          540,
          p.effects.coverGradient[0],
          p.effects.coverGradient[1],
          90
        );
      else shape('Edge', 926, 0, 34, 540, [], 'accent1', 18, 'accent1');
    } else if (layout === 'canvas') {
      if (bullets.length) shape('Body 2', 50, 368, 860, 147, bullets, 'dk1', 15);
    } else if (layout === 'swimlane') {
      shapes.push(
        swimlaneShapes(
          {
            x: Math.round((swimlaneFrame.x * width) / 9144000),
            y: Math.round((swimlaneFrame.y * height) / 5143500),
            cx: Math.round((swimlaneFrame.cx * width) / 9144000),
            cy: Math.round((swimlaneFrame.cy * height) / 5143500)
          },
          bullets
        )
      );
    } else if (isRelationshipDiagram(layout)) {
      shapes.push(relationshipShapes(layout, width, height));
      const geometry = relationshipLayouts[layout];
      const place = (
        box: typeof geometry.title,
        name: string,
        lines: string[],
        size: number,
        bold = false
      ) =>
        shape(
          name,
          box.x / 9525,
          box.y / 9525,
          box.cx / 9525,
          box.cy / 9525,
          lines,
          'dk1',
          size,
          undefined,
          bold
        );
      place(geometry.title, 'Title', [title], 31, true);
      const count = Math.ceil(bullets.length / 3);
      geometry.bodies.forEach((box, index) =>
        place(box, 'Body ' + (index + 2), bullets.slice(index * count, (index + 1) * count), 17)
      );
    } else if (hero) {
      gradientShape('Hero panel', 594, 0, 366, 540, 'accent1', 'dk1', 90);
      shape(
        'Body 2',
        64,
        314,
        462,
        162,
        bullets.length ? bullets.map((line) => `• ${line}`) : [''],
        'dk2',
        16
      );
      shape('Hero eyebrow', 64, 68, 116, 5, [], 'accent1', 18, 'accent1');
      shape(
        'Hero index',
        650,
        96,
        230,
        88,
        [String(bullets.length).padStart(2, '0')],
        'lt1',
        44,
        undefined,
        true
      );
      shape('Hero label', 650, 206, 230, 78, ['KEY INSIGHTS'], 'lt1', 14, undefined, true);
    } else if (layout === 'table') {
      shape('Rule', 64, 137, 832, 2, [], 'accent1', 18, 'accent1');
      table(64, 169, 832, 316, bullets.length ? bullets : ['列一 | 列二 | 列三']);
    } else {
      shape('Rule', 64, 137, 832, 2, [], 'accent1', 18, 'accent1');
      if (preferred !== undefined && bullets.length > preferred) {
        let grid: { columns: number; rows: number; w: number; h: number; size: number } | undefined;
        for (const size of [17, 15, 13, 11]) {
          for (let columns = 1; columns <= bullets.length && columns * 80 <= 832; columns++) {
            const rows = Math.ceil(bullets.length / columns);
            const w = (832 - (columns - 1) * 12) / columns;
            const h = (316 - (rows - 1) * 12) / rows;
            if (h > 32 && bullets.every((line) => textHeight([line], size, w - 24) <= h - 24)) {
              grid = { columns, rows, w, h, size };
              break;
            }
          }
          if (grid) break;
        }
        if (!grid)
          throw new OfficeError(
            'operationInvalid',
            `${layout} 版式的 ${bullets.length} 条内容在 832×316 正文区域、最低 11pt 字号下放不下；请调整版式或拆页。内容未截断，文档未保存。`
          );
        bullets.forEach((line, index) => {
          const x = 64 + (index % grid.columns) * (grid.w + 12);
          const y = 169 + Math.floor(index / grid.columns) * (grid.h + 12);
          shape(
            `Card ${index + 1}`,
            x,
            y,
            grid.w,
            grid.h,
            [],
            'dk1',
            grid.size,
            'accent2',
            false,
            'minor',
            'roundRect'
          );
          shape(
            `Body ${index + 2}`,
            x + 12,
            y + 12,
            grid.w - 24,
            grid.h - 24,
            [line],
            'dk1',
            grid.size
          );
        });
      } else if (layout === 'agenda') {
        const geometry = agendaGeometry(bullets);
        bullets.forEach((line, index) => {
          const row = index % geometry.rows;
          const col = Math.floor(index / geometry.rows);
          const rowH = geometry.heights[row]!;
          const x = 64 + col * (geometry.columnWidth + 24);
          const y =
            166 + geometry.heights.slice(0, row).reduce((sum, height) => sum + height + 8, 0);
          shape(
            `Agenda number ${index + 1}`,
            x + 2,
            y,
            54,
            rowH,
            [String(index + 1).padStart(2, '0')],
            'lt1',
            17,
            index % 2 ? 'accent3' : 'accent1',
            true,
            'major',
            'roundRect'
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            x + 76,
            y + 3,
            geometry.bodyWidth,
            rowH - 4,
            [line],
            'dk1',
            17,
            index % 2 ? 'lt1' : 'accent2',
            index === 0,
            index === 0 ? 'major' : 'minor',
            'roundRect',
            16
          );
        });
      } else if (layout === 'metrics') {
        const items = bullets.length ? bullets : ['指标 | 0'];
        const count = items.length;
        const cardW = (832 - (count - 1) * 18) / count;
        items.forEach((line, index) => {
          const [label = '', ...values] = line.split('|').map((item) => item.trim());
          const value = values.length ? values.join(' | ') : '';
          const x = 64 + index * (cardW + 18);
          shape(
            `Metric card ${index + 1}`,
            x,
            184,
            cardW,
            260,
            [],
            'dk1',
            18,
            index === 0 ? 'accent1' : 'accent2',
            false,
            'minor',
            'roundRect'
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            x + 22,
            222,
            cardW - 44,
            62,
            [value],
            index === 0 ? 'lt1' : 'accent1',
            count > 3 ? 25 : 34,
            undefined,
            true
          );
          shape(
            `Metric label ${index + 1}`,
            x + 22,
            326,
            cardW - 44,
            72,
            [label],
            index === 0 ? 'lt1' : 'dk1',
            15,
            undefined,
            false
          );
        });
      } else if (layout === 'timeline') {
        const items = bullets.length ? bullets : [''];
        shape('Timeline line', 102, 289, 756, 4, [], 'accent1', 18, 'accent1');
        const gap = items.length > 1 ? 756 / (items.length - 1) : 0;
        items.forEach((line, index) => {
          const x = 102 + index * gap;
          shape(
            `Timeline point ${index + 1}`,
            x - 13,
            278,
            28,
            28,
            [],
            'lt1',
            18,
            index % 2 ? 'accent3' : 'accent1',
            false,
            'minor',
            'ellipse'
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            Math.max(64, Math.min(790, x - 70)),
            index % 2 ? 320 : 196,
            140,
            78,
            [line],
            'dk1',
            14,
            undefined,
            index === 0
          );
        });
      } else if (layout === 'matrix') {
        const items = bullets.length ? bullets : [''];
        items.forEach((line, index) => {
          const col = index % 2,
            row = Math.floor(index / 2),
            x = 64 + col * 424,
            y = 170 + row * 158;
          shape(
            `Matrix card ${index + 1}`,
            x,
            y,
            404,
            138,
            [],
            'dk1',
            18,
            index === 0 ? 'accent1' : index === 1 ? 'accent2' : index === 2 ? 'lt1' : 'accent3',
            false,
            'minor',
            'roundRect'
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            x + 24,
            y + 28,
            356,
            84,
            [line],
            index === 0 ? 'lt1' : 'dk1',
            16,
            undefined,
            index === 0
          );
        });
      } else if (layout === 'case-study' || layout === 'decision' || layout === 'branch') {
        const frames: [number, number, number, number][] =
          layout === 'case-study'
            ? [
                [64, 169, 388, 305],
                [492, 169, 404, 305]
              ]
            : [
                [64, 169, 388, 305],
                [492, 169, 404, 140],
                [492, 329, 404, 145]
              ];
        const perFrame = Math.max(1, Math.ceil(bullets.length / frames.length));
        const nodes = frames.map(([x, y, w, h], index) => {
          const lines = bullets.slice(index * perFrame, (index + 1) * perFrame);
          if (layout === 'branch') {
            shape(`Body ${index + 2}`, x, y, w, h, lines, 'dk1', 18, 'lt2');
          } else {
            shape(`Rule ${index + 1}`, x, y, w, 4, [], 'accent1', 18, 'accent1');
            shape(`Body ${index + 2}`, x, y + 18, w, h - 18, lines, 'dk1', 18);
          }
          return { id, x: emuX(x), y: emuY(y), cx: emuX(w), cy: emuY(h) };
        });
        if (layout === 'branch') {
          for (const target of nodes.slice(1)) {
            const start = nodes[0]!;
            shapes.push(branchConnector(start, target, start.id, target.id, ++id));
          }
        }
      } else if (layout === 'comparison') {
        const mid = Math.ceil(bullets.length / 2);
        [bullets.slice(0, mid), bullets.slice(mid)].forEach((items, col) => {
          const x = 64 + col * 428;
          shape(
            `Comparison card ${col + 1}`,
            x,
            170,
            404,
            306,
            [],
            'dk1',
            18,
            col === 0 ? 'accent2' : 'lt1',
            false,
            'minor',
            'roundRect'
          );
          shape(
            `Comparison label ${col + 1}`,
            x + 24,
            194,
            112,
            34,
            [col === 0 ? '方案 A' : '方案 B'],
            col === 0 ? 'accent1' : 'accent3',
            15,
            undefined,
            true
          );
          shape(
            col === 0 ? 'Body 2' : 'Body 3',
            x + 24,
            252,
            350,
            188,
            items.map((line) => `• ${line}`),
            'dk1',
            16
          );
        });
      } else if (layout === 'dashboard') {
        const items = bullets.length ? bullets : [''];
        const highlights = items.slice(0, 4);
        highlights.forEach((line, index) => {
          const [label = '', ...values] = line.split('|').map((item) => item.trim());
          const value = values.length ? values.join(' | ') : '';
          const x = 64 + index * 205;
          shape(
            `Dashboard card ${index + 1}`,
            x,
            172,
            187,
            144,
            [],
            'dk1',
            18,
            index === 0 ? 'accent1' : 'accent2',
            false,
            'minor',
            'roundRect'
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            x + 18,
            195,
            151,
            44,
            [value],
            index === 0 ? 'lt1' : 'accent1',
            25,
            undefined,
            true
          );
          shape(
            `Dashboard label ${index + 1}`,
            x + 18,
            258,
            151,
            34,
            [label],
            index === 0 ? 'lt1' : 'dk2',
            12
          );
        });
        shape(
          'Dashboard insight panel',
          64,
          340,
          802,
          126,
          [],
          'dk1',
          18,
          'lt1',
          false,
          'minor',
          'roundRect'
        );
        shape(
          `Body ${highlights.length + 2}`,
          88,
          366,
          754,
          78,
          items.slice(4).length ? items.slice(4).map((line) => `• ${line}`) : ['关键结论'],
          'dk1',
          15
        );
      } else if (layout === 'columns') {
        const mid = Math.ceil(bullets.length / 2);
        for (let col = 0; col < 2; col++) {
          shape(`Panel ${col}`, 64 + col * 428, 169, 404, 307, [], 'dk1', 18, 'accent2');
          shape(
            col === 0 ? 'Body 2' : 'Body 3',
            86 + col * 428,
            191,
            360,
            266,
            (col === 0 ? bullets.slice(0, mid) : bullets.slice(mid)).map((line) => `• ${line}`),
            'dk1',
            16
          );
        }
      } else if (layout === 'steps') {
        const count = Math.max(bullets.length, 1),
          w = (832 - (count - 1) * 20) / count;
        for (let index = 0; index < count; index++) {
          const x = 64 + index * (w + 20);
          shape(
            `Step ${index + 1}`,
            x,
            174,
            w,
            56,
            [String(index + 1).padStart(2, '0')],
            'accent1',
            29,
            undefined,
            true
          );
          shape(
            index === 0 ? 'Body 2' : `Body ${index + 2}`,
            x,
            252,
            w - 6,
            236,
            [bullets[index] ?? ''],
            'dk1',
            count > 3 ? 14 : 17
          );
        }
      } else {
        shape(
          'Body 2',
          76,
          174,
          808,
          318,
          bullets.length ? bullets.map((line) => `• ${line}`) : [''],
          'dk1',
          bullets.join('').length > 220 ? 16 : 20
        );
      }
      const family = ['tech', 'industrial'].includes(theme)
        ? 'digital'
        : ['training', 'education', 'medical'].includes(theme)
          ? 'soft'
          : ['vibrant', 'government', 'luxury'].includes(theme)
            ? 'editorial'
            : 'precision';
      if (family === 'digital') {
        shape(
          'Theme chip 1',
          874,
          46,
          20,
          20,
          [],
          'lt1',
          10,
          'accent1',
          false,
          'minor',
          'roundRect'
        );
        shape(
          'Theme chip 2',
          900,
          46,
          10,
          20,
          [],
          'lt1',
          10,
          'accent3',
          false,
          'minor',
          'roundRect'
        );
      } else if (family === 'soft') {
        shape('Theme orb', 884, 44, 34, 34, [], 'lt1', 10, 'accent2', false, 'minor', 'ellipse');
      } else if (family === 'editorial') {
        shape('Theme folio', 870, 45, 50, 32, ['01'], 'accent1', 11, undefined, true);
      } else {
        shape('Theme rail', 908, 42, 4, 76, [], 'accent1', 10, 'accent1');
      }
    }
  }
  // Cover and quote override the background; every other layout inherits the
  // master background (paper slot) so master styling applies deck-wide.
  const background = cover
    ? `<p:bg><p:bgPr><a:solidFill>${slotColor('dk1')}</a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    : quote
      ? `<p:bg><p:bgPr><a:solidFill>${slotColor('accent2')}</a:solidFill><a:effectLst/></p:bgPr></p:bg>`
      : '';
  return utf8Encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${background}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join('')}</p:spTree></p:cSld></p:sld>`
  );
}
