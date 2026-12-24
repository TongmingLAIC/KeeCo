/** Color variants of the six structural themes. A recolor is not its own theme. */
import { OfficeError } from './protocol.js';
import { OFFICE_THEME_IDS, type OfficeThemeId } from './theme-ids.js';

export interface ThemeVariant {
  id: string;
  name: string;
  ink: string;
  paper: string;
  accent: string;
  /** Earlier recolor-only deck id this palette replaces. */
  legacy?: string;
}

export interface ThemeColors {
  ink: string;
  paper: string;
  accent: string;
}

/** Occasions a theme is for. listthemes returns these; they are not a default choice. */
export const OFFICE_THEME_SCENES: Record<OfficeThemeId, readonly string[]> = {
  briefing: ['周报', '季度回顾', '经营汇报'],
  launch: ['发布', '路演'],
  defense: ['答辩', '论文', '课题汇报'],
  civic: ['政务', '公文配图', '通知'],
  studio: ['活动', '创意提案'],
  plain: ['内部草稿']
};

export const OFFICE_THEME_VARIANTS: Record<OfficeThemeId, readonly ThemeVariant[]> = {
  briefing: [
    { id: 'default', name: '商务汇报', ink: '1C2834', paper: 'F7F4EF', accent: '8C3A2F' },
    {
      id: 'business',
      name: '简约商务',
      ink: '19344B',
      paper: 'FFFFFF',
      accent: '396FC5',
      legacy: 'business'
    },
    {
      id: 'report',
      name: '项目汇报',
      ink: '202B46',
      paper: 'F8FAFD',
      accent: '327E99',
      legacy: 'report'
    },
    {
      id: 'finance',
      name: '稳健墨绿',
      ink: '1F3325',
      paper: 'FFFFFF',
      accent: '2F9E44',
      legacy: 'finance'
    }
  ],
  launch: [
    { id: 'default', name: '科技发布', ink: 'E8EEF4', paper: '0E141B', accent: '3DDCFF' },
    {
      id: 'tech',
      name: '科技紫',
      ink: '141433',
      paper: 'FFFFFF',
      accent: '6C5CE7',
      legacy: 'tech'
    },
    {
      id: 'medical',
      name: '医疗健康',
      ink: '123F4B',
      paper: 'F9FDFE',
      accent: '1590A8',
      legacy: 'medical'
    }
  ],
  defense: [
    { id: 'default', name: '学术答辩', ink: '1A1A1A', paper: 'FFFFFF', accent: '1F4E79' },
    {
      id: 'education',
      name: '教育学堂',
      ink: '27364B',
      paper: 'FDFCF8',
      accent: '2D6CDF',
      legacy: 'education'
    },
    {
      id: 'training',
      name: '培训讲义',
      ink: '214A43',
      paper: 'FCFAF5',
      accent: '368476',
      legacy: 'training'
    }
  ],
  civic: [
    { id: 'default', name: '政务', ink: '2B2B2B', paper: 'FFF8F6', accent: 'C00000' },
    {
      id: 'government',
      name: '政务庄重',
      ink: '33201C',
      paper: 'FFFCF8',
      accent: 'AF1E2D',
      legacy: 'government'
    }
  ],
  studio: [
    { id: 'default', name: '创意', ink: '241C15', paper: 'FBF7F2', accent: 'E85D04' },
    {
      id: 'vibrant',
      name: '活力暖橙',
      ink: '5C2E0D',
      paper: 'FFFDF8',
      accent: 'E8590C',
      legacy: 'vibrant'
    },
    {
      id: 'industrial',
      name: '智能制造',
      ink: '22262B',
      paper: 'FBFAF8',
      accent: 'DB7A18',
      legacy: 'industrial'
    },
    {
      id: 'luxury',
      name: '轻奢雅金',
      ink: '23201C',
      paper: 'FFFEF9',
      accent: '9C7C3C',
      legacy: 'luxury'
    }
  ],
  plain: [
    { id: 'default', name: '极简', ink: '222222', paper: 'FFFFFF', accent: '444444' },
    {
      id: 'legal',
      name: '法务严谨',
      ink: '2B2F36',
      paper: 'FFFFFF',
      accent: '3E5C76',
      legacy: 'legal'
    }
  ]
};

/** A retired recolor-only id, placed on one of the six structural themes. */
export function legacyThemeTarget(
  theme: string
): { themeId: OfficeThemeId; variantId: string } | undefined {
  for (const themeId of OFFICE_THEME_IDS) {
    const found = OFFICE_THEME_VARIANTS[themeId].find((item) => item.legacy === theme);
    if (found) return { themeId, variantId: found.id };
  }
  return undefined;
}

export function isThemeVariant(themeId: string, variantId: string): boolean {
  if (!(OFFICE_THEME_IDS as readonly string[]).includes(themeId)) return false;
  return OFFICE_THEME_VARIANTS[themeId as OfficeThemeId].some((item) => item.id === variantId);
}

/** Undefined means the shipped file's own colors. An unknown id is rejected. */
export function themeVariantColors(
  themeId: OfficeThemeId,
  variantId: string | undefined
): ThemeColors | undefined {
  if (variantId === undefined || variantId === '' || variantId === 'default') return undefined;
  const found = OFFICE_THEME_VARIANTS[themeId].find((item) => item.id === variantId);
  if (!found) throw new OfficeError('operationInvalid', `Unknown color variant ${variantId}.`);
  return { ink: found.ink, paper: found.paper, accent: found.accent };
}

function paintSlot(xml: string, slot: string, hex: string): string {
  return xml.replace(new RegExp(`(<a:${slot}><a:srgbClr val=")[0-9A-Fa-f]{6}("/>)`), `$1${hex}$2`);
}

export function presentationAccentSlots({
  accent,
  ink,
  paper
}: ThemeColors): Record<string, string> {
  const mix = (a: string, b: string, t: number) =>
    [0, 2, 4]
      .map((i) =>
        Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t)
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
      .toUpperCase();
  return {
    accent1: accent,
    accent2: mix(accent, paper, 0.48),
    accent3: ink,
    accent4: mix(ink, paper, 0.52),
    accent5: mix(accent, ink, 0.46),
    accent6: mix(ink, paper, 0.29)
  };
}

export function paintThemeXml(xml: string, colors: ThemeColors): string {
  let next = xml;
  for (const slot of ['dk1', 'dk2']) next = paintSlot(next, slot, colors.ink);
  next = paintSlot(next, 'lt2', colors.paper);
  for (const [slot, color] of Object.entries(presentationAccentSlots(colors)))
    next = paintSlot(next, slot, color);
  next = paintSlot(next, 'hlink', colors.accent);
  return next;
}

function paintStyle(xml: string, styleId: string, hex: string): string {
  return xml.replace(
    new RegExp(
      `(<w:style\\b[^>]*w:styleId="${styleId}"[\\s\\S]*?<w:color w:val=")[0-9A-Fa-f]{6}(")`
    ),
    `$1${hex}$2`
  );
}

/** Office paper/cells stay white; presentation palettes may use light ink.
 * Preserve hue while reaching readable text contrast on the actual surface. */
export function readableThemeText(foreground: string, background = 'FFFFFF'): string {
  const rgb = (hex: string) => [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance = (hex: string) =>
    rgb(hex).reduce((sum, channel, index) => {
      const value = channel / 255;
      return (
        sum +
        (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) *
          [0.2126, 0.7152, 0.0722][index]!
      );
    }, 0);
  const contrast = (hex: string) =>
    (Math.max(luminance(hex), luminance(background)) + 0.05) /
    (Math.min(luminance(hex), luminance(background)) + 0.05);
  if (contrast(foreground) >= 4.5) return foreground;
  const target = contrast('000000') >= contrast('FFFFFF') ? 0 : 255;
  const channels = rgb(foreground);
  for (let step = 1; step <= 100; step++) {
    const candidate = channels
      .map((channel) =>
        Math.round(channel + ((target - channel) * step) / 100)
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
      .toUpperCase();
    if (contrast(candidate) >= 4.5) return candidate;
  }
  return target ? 'FFFFFF' : '000000';
}

export function readableDocxStyles(xml: string): string {
  return xml.replace(/<w:style\b[\s\S]*?<\/w:style>/g, (style) => {
    const background = /<w:shd\b[^>]*w:fill="([0-9A-Fa-f]{6})"/.exec(style)?.[1] ?? 'FFFFFF';
    return style.replace(
      /<w:color w:val="([0-9A-Fa-f]{6})"\/>/g,
      (_all, hex: string) => `<w:color w:val="${readableThemeText(hex, background)}"/>`
    );
  });
}

export function recolorDocxStyles(xml: string, colors: ThemeColors): string {
  const painted = paintStyle(
    paintStyle(
      paintStyle(
        paintStyle(
          paintStyle(xml, 'Title', readableThemeText(colors.accent)),
          'Subtitle',
          readableThemeText(colors.ink)
        ),
        'Caption',
        readableThemeText(colors.accent)
      ),
      'Heading1',
      readableThemeText(colors.ink)
    ),
    'Heading3',
    readableThemeText(colors.ink)
  );
  return paintStyle(painted, 'Quote', readableThemeText(colors.ink))
    .replace(/<w:style\b[^>]*w:styleId="Quote"[\s\S]*?<\/w:style>/, (style) =>
      style.replace(/w:color="[0-9A-Fa-f]{6}"/g, `w:color="${colors.accent}"`)
    )
    .replace(
      /(<w:style\b[^>]*w:styleId="ThemeTable"[\s\S]*?<w:shd\b[^>]*w:fill=")[0-9A-Fa-f]{6}(")/,
      `$1${colors.accent}$2`
    )
    .replace(/(<w:style\b[^>]*w:styleId="ThemeTable"[\s\S]*?<\/w:style>)/, (style) =>
      style
        .replace(/w:color="[0-9A-Fa-f]{6}"/g, `w:color="${colors.ink}"`)
        .replace(
          /<w:color w:val="[0-9A-Fa-f]{6}"\/>/g,
          `<w:color w:val="${readableThemeText(colors.ink, colors.accent)}"/>`
        )
    );
}

export function recolorDocxChrome(xml: string, from: ThemeColors, to: ThemeColors): string {
  return xml
    .replaceAll(from.accent, to.accent)
    .replaceAll(from.ink, to.ink)
    .replaceAll(from.paper, to.paper);
}

export interface BrandPaint {
  ink?: string;
  accent?: string;
  paper?: string;
}

export function paintBrandThemeXml(xml: string, colors: BrandPaint): string {
  let next = xml;
  if (colors.ink) for (const slot of ['dk1', 'dk2']) next = paintSlot(next, slot, colors.ink);
  if (colors.paper) next = paintSlot(next, 'lt2', colors.paper);
  if (colors.accent)
    for (const slot of ['accent1', 'accent2', 'accent4', 'hlink'])
      next = paintSlot(next, slot, colors.accent);
  return next;
}

export function paintBrandDocxStyles(xml: string, colors: BrandPaint): string {
  let next = xml;
  if (colors.accent) {
    next = paintStyle(next, 'Title', colors.accent);
    next = paintStyle(next, 'Caption', colors.accent);
    next = next.replace(/<w:style\b[^>]*w:styleId="Quote"[\s\S]*?<\/w:style>/, (style) =>
      style.replace(/w:color="[0-9A-Fa-f]{6}"/g, `w:color="${colors.accent}"`)
    );
    next = next.replace(
      /(<w:style\b[^>]*w:styleId="ThemeTable"[\s\S]*?<w:shd\b[^>]*w:fill=")[0-9A-Fa-f]{6}(")/,
      `$1${colors.accent}$2`
    );
  }
  if (colors.ink) {
    next = paintStyle(next, 'Subtitle', colors.ink);
    next = paintStyle(next, 'Quote', colors.ink);
    next = paintStyle(next, 'Heading1', colors.ink);
    next = paintStyle(next, 'Heading3', colors.ink);
    next = next.replace(/(<w:style\b[^>]*w:styleId="ThemeTable"[\s\S]*?<\/w:style>)/, (style) =>
      style.replace(/w:color="[0-9A-Fa-f]{6}"/g, `w:color="${colors.ink}"`)
    );
  }
  if (colors.paper) {
    next = next.replace(/(<w:style\b[^>]*w:styleId="ThemeTable"[\s\S]*?<\/w:style>)/, (style) =>
      style.replace(/<w:color w:val="[0-9A-Fa-f]{6}"\/>/g, `<w:color w:val="${colors.paper}"/>`)
    );
  }
  return next;
}

export function paintBrandDocxChrome(xml: string, hex: string): string {
  return xml.replace(/<w:color w:val="[0-9A-Fa-f]{6}"\/>/g, `<w:color w:val="${hex}"/>`);
}

export function paintBrandFontNames(
  xml: string,
  fonts: { latin?: string | undefined; eastAsia?: string | undefined }
): string {
  const safe = (value: string): string => {
    if (value.trim() === '' || /["<>&]/.test(value))
      throw new OfficeError('operationInvalid', '品牌字体名称无效。');
    return value;
  };
  let next = xml;
  if (fonts.eastAsia) {
    const name = safe(fonts.eastAsia);
    next = next
      .replace(/w:eastAsia="[^"]*"/g, `w:eastAsia="${name}"`)
      .replace(/<a:ea typeface="[^"]*"/g, `<a:ea typeface="${name}"`)
      .replace(/(<a:font script="(?:Hans|Hant)" typeface=")[^"]*"/g, `$1${name}"`)
      .replace(/<name val="[^"]*"/g, `<name val="${name}"`);
  }
  if (fonts.latin) {
    const name = safe(fonts.latin);
    next = next
      .replace(/w:ascii="[^"]*"/g, `w:ascii="${name}"`)
      .replace(/w:hAnsi="[^"]*"/g, `w:hAnsi="${name}"`)
      .replace(/<a:latin typeface="[^"]*"/g, `<a:latin typeface="${name}"`);
  }
  return next;
}

export function paintBrandXlsxStyles(xml: string, colors: BrandPaint): string {
  let next = xml;
  if (colors.ink)
    next = next.replace(/<color rgb="FF[0-9A-Fa-f]{6}"\/>/g, `<color rgb="FF${colors.ink}"/>`);
  if (colors.accent)
    next = next.replace(
      /<fgColor rgb="FF[0-9A-Fa-f]{6}"\/>/g,
      `<fgColor rgb="FF${colors.accent}"/>`
    );
  return next;
}

export function recolorXlsxStyles(xml: string, colors: ThemeColors): string {
  const paperInk = readableThemeText(colors.ink);
  const fillInk = readableThemeText(colors.ink, colors.accent);
  let next = xml
    .replace(/<color rgb="FF[0-9A-Fa-f]{6}"\/>/g, `<color rgb="FF${paperInk}"/>`)
    .replace(/<fgColor rgb="FF[0-9A-Fa-f]{6}"\/>/g, `<fgColor rgb="FF${colors.accent}"/>`);
  // Separate filled cells from line-only cells: one font cannot be readable
  // against both a dark accent fill and white paper.
  next = next.replace(/<fonts count="(\d+)">([\s\S]*?)<\/fonts>/, (_all, count, body: string) => {
    const fonts = body.match(/<font>[\s\S]*?<\/font>/g) ?? [];
    const filled = (fonts[1] ?? '').replace(
      /<color rgb="FF[0-9A-Fa-f]{6}"\/>/,
      `<color rgb="FF${fillInk}"/>`
    );
    if (fonts.length === 2) fonts.push(filled);
    else if (fonts.length === 3) fonts[2] = filled;
    return `<fonts count="${fonts.length || count}">${fonts.join('')}</fonts>`;
  });
  next = next.replace(/<xf\b[^>]*fontId="[12]"[^>]*fillId="2"[^>]*\/>/g, (xf) =>
    xf.replace(/fontId="[12]"/, 'fontId="2"')
  );
  return next.replace(/<dxf>[\s\S]*?<\/dxf>/g, (dxf) =>
    dxf.includes('<fill>')
      ? dxf.replace(/<color rgb="FF[0-9A-Fa-f]{6}"\/>/, `<color rgb="FF${fillInk}"/>`)
      : dxf
  );
}
