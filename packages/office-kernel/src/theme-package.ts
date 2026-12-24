/** Shipped Office theme packages. Runtime fills placeholders; it does not invent layout geometry. */
import { swimlaneFrame, swimlaneShapes } from './swimlane.js';
import { relationshipLayouts } from './relationship-diagrams.js';
import { utf8Encode } from './bytes.js';
import { openDocument } from './document.js';
import type { KernelHost } from './host.js';
import { textOccupancy, type ElementModel } from './model.js';
import { OfficeError } from './protocol.js';
import { OFFICE_THEME_TABLE_STYLE, officeChartStyle, type OfficeThemeId } from './theme-ids.js';
import {
  presentationAccentSlots,
  paintThemeXml,
  themeVariantColors,
  type ThemeColors
} from './theme-variants.js';
import { adoptLayoutTypeSize, realignSlideMedia } from './theme-slide.js';
import { attr, elementsByNs, NS, parseXml } from './xml.js';
import {
  parseZip,
  readPartBytes,
  replaceZipParts,
  requireEntry,
  writeZip,
  zipFromParts
} from './zip.js';

export {
  OFFICE_THEME_IDS,
  OFFICE_THEME_TABLE_STYLE,
  isOfficeThemeId,
  officeChartStyle
} from './theme-ids.js';
export type { OfficeThemeId } from './theme-ids.js';

export const THEME_LAYOUTS = [
  'cover',
  'agenda',
  'section',
  'bullets',
  'columns',
  'comparison',
  'picture',
  'data',
  'quote',
  'end',
  'steps',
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
export type ThemeLayoutName = (typeof THEME_LAYOUTS)[number];

interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
}
interface LayoutSpec {
  title: Box;
  bodies: Box[];
  extras?: Array<{ name: string; box: Box; type: string; idx: string }>;
  /** Layout-owned decoration. It is not copied onto the slide. */
  rail?: Box;
  /** Non-text shapes belonging to the master layout, painted below placeholders. */
  marks?: Array<{
    name: string;
    box: Box;
    paint: 'accent1' | 'dk1' | 'lt2';
    opacity?: number;
    geom?: 'ellipse';
  }>;
}
interface ThemeSpec {
  name: string;
  paper: string;
  ink: string;
  accent: string;
  layouts: Record<ThemeLayoutName, LayoutSpec>;
}

const latin = 'Arial';
const eastAsia = 'PingFang SC';
const hant = 'PingFang TC';

function box(x: number, y: number, cx: number, cy: number): Box {
  return { x, y, cx, cy };
}

// The board is 720 × 405 pt. Related parts share a baseline within each composition.
function pt(x: number, y: number, width: number, height: number): Box {
  return box(x * 12700, y * 12700, width * 12700, height * 12700);
}
const diagramLayouts = {
  ...relationshipLayouts,
  figure: { title: pt(43, 117, 325, 160), bodies: [pt(385, 142, 286, 166)] },
  canvas: { title: pt(38, 17, 644, 68), bodies: [pt(38, 276, 644, 110)] },
  swimlane: { title: pt(38, 17, 644, 72), bodies: [swimlaneFrame] },
  exhibit: {
    title: pt(38, 17, 646, 72),
    bodies: [pt(38, 323, 644, 65)],
    extras: [
      { name: 'Evidence image', box: pt(38, 102, 300, 204), type: 'pic', idx: '2' },
      { name: 'Evidence chart', box: pt(361, 102, 323, 204), type: 'chart', idx: '3' }
    ]
  },
  branch: {
    title: pt(38, 25, 644, 68),
    bodies: [pt(38, 170, 218, 132), pt(328, 99, 348, 129), pt(328, 245, 348, 129)]
  },
  steps: {
    title: pt(38, 28, 644, 76),
    bodies: [pt(38, 170, 192, 194), pt(262, 170, 192, 194), pt(486, 170, 196, 194)],
    marks: [
      { name: 'Process line', box: pt(45, 142, 452, 2), paint: 'accent1' },
      ...[38, 262, 486].map((x) => ({
        name: 'Process node',
        box: pt(x, 135, 16, 16),
        paint: 'accent1' as const,
        geom: 'ellipse' as const
      }))
    ]
  },
  'case-study': {
    title: pt(38, 26, 644, 68),
    bodies: [pt(54, 143, 253, 196), pt(375, 141, 299, 208)],
    marks: [
      { name: 'Source document', box: pt(37, 117, 288, 242), paint: 'accent1', opacity: 11000 },
      { name: 'Response rule', box: pt(375, 117, 299, 3), paint: 'accent1' }
    ]
  },
  decision: {
    title: pt(38, 25, 644, 68),
    bodies: [pt(42, 142, 280, 209), pt(366, 122, 307, 105), pt(366, 255, 307, 107)],
    marks: [
      { name: 'Decision rule', box: pt(38, 117, 284, 4), paint: 'accent1' },
      { name: 'Evidence rule', box: pt(366, 238, 307, 1), paint: 'dk1' }
    ]
  }
} satisfies Pick<
  Record<ThemeLayoutName, LayoutSpec>,
  | 'steps'
  | 'case-study'
  | 'decision'
  | 'branch'
  | keyof typeof relationshipLayouts
  | 'exhibit'
  | 'figure'
  | 'swimlane'
  | 'canvas'
>;

/** Six compositions. A recolor of one geometry is not a theme. */
const themeLayouts: Record<OfficeThemeId, Record<ThemeLayoutName, LayoutSpec>> = {
  briefing: {
    ...diagramLayouts,
    cover: {
      title: pt(44, 114, 596, 132),
      bodies: [pt(46, 275, 508, 91)],
      marks: [{ name: 'Cover rule', box: pt(46, 263, 64, 1.5), paint: 'accent1' }]
    },
    agenda: {
      title: box(540000, 280000, 8000000, 760000),
      bodies: [box(540000, 1140000, 3900000, 3600000), box(4700000, 1140000, 3900000, 3600000)]
    },
    section: { title: box(720000, 1900000, 7700000, 1200000), bodies: [] },
    bullets: {
      title: box(540000, 280000, 8000000, 720000),
      bodies: [box(540000, 1200000, 8060000, 3600000)]
    },
    columns: {
      title: box(540000, 240000, 8000000, 760000),
      bodies: [box(540000, 1100000, 3900000, 3600000), box(4700000, 1100000, 3900000, 3600000)]
    },
    comparison: {
      title: box(540000, 220000, 8000000, 760000),
      bodies: [box(420000, 1100000, 4000000, 3600000), box(4700000, 1100000, 4000000, 3600000)]
    },
    picture: {
      title: box(540000, 240000, 4200000, 760000),
      bodies: [box(540000, 1100000, 4000000, 3600000)],
      extras: [
        { name: 'Picture', box: box(4800000, 400000, 3900000, 4400000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(540000, 180000, 8000000, 760000),
      bodies: [box(540000, 3900000, 8000000, 900000)],
      extras: [
        { name: 'Chart', box: box(540000, 1000000, 8000000, 2800000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(900000, 1500000, 7300000, 1800000),
      bodies: [box(900000, 3450000, 7110000, 1350000)]
    },
    end: { title: box(720000, 2000000, 7700000, 1000000), bodies: [] }
  },
  launch: {
    ...diagramLayouts,
    cover: {
      title: box(540000, 3600000, 6200000, 900000),
      bodies: [box(540000, 4550000, 5000000, 520000)],
      rail: box(0, 0, 9144000, 220000)
    },
    agenda: {
      title: box(420000, 420000, 4000000, 4200000),
      bodies: [box(4700000, 420000, 4000000, 2000000), box(4700000, 2600000, 4000000, 2000000)]
    },
    section: {
      title: box(540000, 3200000, 8000000, 1000000),
      bodies: [],
      rail: box(0, 4900000, 9144000, 243500)
    },
    bullets: {
      title: box(420000, 360000, 3600000, 4400000),
      bodies: [box(4300000, 360000, 4400000, 4400000)]
    },
    columns: {
      title: box(420000, 200000, 8300000, 760000),
      bodies: [box(420000, 1020000, 4000000, 1700000), box(4700000, 2920000, 4000000, 1800000)]
    },
    comparison: {
      title: box(420000, 200000, 8300000, 760000),
      bodies: [box(420000, 1020000, 8300000, 1700000), box(420000, 2900000, 8300000, 1800000)]
    },
    picture: {
      title: box(420000, 4200000, 8300000, 760000),
      bodies: [],
      extras: [
        { name: 'Picture', box: box(420000, 240000, 8300000, 3800000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(420000, 200000, 3000000, 4600000),
      bodies: [],
      extras: [
        { name: 'Chart', box: box(3600000, 200000, 5100000, 4600000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(700000, 700000, 7700000, 2800000),
      bodies: [box(700000, 3570000, 7200000, 1260000)],
      rail: box(0, 0, 120000, 5143500)
    },
    end: { title: box(540000, 3800000, 7000000, 800000), bodies: [] }
  },
  defense: {
    ...diagramLayouts,
    cover: {
      title: box(1600000, 1800000, 5900000, 1000000),
      bodies: [box(2100000, 3000000, 4900000, 520000)]
    },
    agenda: {
      title: box(1400000, 280000, 6300000, 760000),
      bodies: [box(1400000, 1100000, 6300000, 1600000), box(1400000, 2900000, 6300000, 1600000)]
    },
    section: { title: box(1600000, 2000000, 5900000, 900000), bodies: [] },
    bullets: {
      title: box(1400000, 280000, 6300000, 760000),
      bodies: [box(1400000, 1140000, 6300000, 3600000)]
    },
    columns: {
      title: box(1400000, 240000, 6300000, 760000),
      bodies: [box(1400000, 1100000, 3000000, 3600000), box(4600000, 1100000, 3000000, 3600000)]
    },
    comparison: {
      title: box(1400000, 220000, 6300000, 760000),
      bodies: [box(1200000, 1100000, 3200000, 3600000), box(4700000, 1100000, 3200000, 3600000)]
    },
    picture: {
      title: box(1400000, 240000, 6300000, 760000),
      bodies: [box(1400000, 4000000, 6300000, 700000)],
      extras: [
        { name: 'Picture', box: box(2200000, 1060000, 4700000, 2800000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(1400000, 200000, 6300000, 760000),
      bodies: [box(1400000, 4000000, 6300000, 700000)],
      extras: [
        { name: 'Chart', box: box(1400000, 1020000, 6300000, 2800000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(1700000, 1400000, 5700000, 1600000),
      bodies: [box(1700000, 3200000, 6200000, 1400000)]
    },
    end: { title: box(1600000, 2100000, 5900000, 800000), bodies: [] }
  },
  civic: {
    ...diagramLayouts,
    cover: {
      title: box(540000, 1400000, 8060000, 1000000),
      bodies: [box(540000, 2600000, 8060000, 520000)],
      rail: box(0, 0, 9144000, 280000)
    },
    agenda: {
      title: box(540000, 460000, 8060000, 760000),
      bodies: [box(540000, 1300000, 8060000, 1600000), box(540000, 3100000, 8060000, 1600000)],
      rail: box(0, 0, 9144000, 160000)
    },
    section: {
      title: box(540000, 1700000, 8060000, 1100000),
      bodies: [],
      rail: box(0, 0, 9144000, 280000)
    },
    bullets: {
      title: box(540000, 420000, 8060000, 760000),
      bodies: [box(540000, 1300000, 8060000, 3400000)],
      rail: box(0, 0, 9144000, 140000)
    },
    columns: {
      title: box(540000, 420000, 8060000, 760000),
      bodies: [box(540000, 1280000, 3900000, 3400000), box(4700000, 1280000, 3900000, 3400000)]
    },
    comparison: {
      title: box(540000, 360000, 8060000, 760000),
      bodies: [box(420000, 1220000, 4000000, 3600000), box(4700000, 1220000, 4000000, 3600000)]
    },
    picture: {
      title: box(540000, 360000, 4000000, 760000),
      bodies: [box(540000, 1180000, 3800000, 3600000)],
      extras: [
        { name: 'Picture', box: box(4700000, 360000, 4000000, 4300000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(540000, 280000, 8060000, 760000),
      bodies: [box(540000, 4000000, 8060000, 800000)],
      extras: [
        { name: 'Chart', box: box(540000, 1100000, 8060000, 2800000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(720000, 1200000, 7700000, 1800000),
      bodies: [box(720000, 3160000, 7450000, 1500000)],
      rail: box(0, 4900000, 9144000, 243500)
    },
    end: {
      title: box(540000, 1900000, 8060000, 900000),
      bodies: [],
      rail: box(0, 0, 9144000, 280000)
    }
  },
  studio: {
    ...diagramLayouts,
    cover: {
      title: box(480000, 3900000, 5200000, 900000),
      bodies: [box(480000, 240000, 3600000, 800000)],
      rail: box(7600000, 0, 1544000, 5143500)
    },
    agenda: {
      title: box(360000, 360000, 5000000, 760000),
      bodies: [box(360000, 1220000, 4000000, 3400000), box(4700000, 1220000, 2700000, 3400000)]
    },
    section: {
      title: box(360000, 3000000, 6200000, 1400000),
      bodies: [],
      rail: box(7000000, 2800000, 1800000, 1800000)
    },
    bullets: {
      title: box(360000, 240000, 5000000, 800000),
      bodies: [box(360000, 1200000, 5600000, 3600000)],
      rail: box(8200000, 0, 944000, 5143500)
    },
    columns: {
      title: box(360000, 200000, 8400000, 760000),
      bodies: [box(360000, 1060000, 5200000, 3700000), box(5800000, 1060000, 2900000, 3700000)]
    },
    comparison: {
      title: box(360000, 200000, 4000000, 4600000),
      bodies: [box(4600000, 200000, 4100000, 2200000), box(4600000, 2600000, 4100000, 2200000)]
    },
    picture: {
      title: box(360000, 3900000, 5000000, 800000),
      bodies: [],
      extras: [
        { name: 'Picture', box: box(360000, 200000, 8400000, 3500000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(360000, 200000, 8400000, 760000),
      bodies: [box(360000, 3900000, 4000000, 900000)],
      extras: [
        { name: 'Chart', box: box(360000, 1020000, 5200000, 2700000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(480000, 600000, 6200000, 2400000),
      bodies: [box(480000, 3200000, 6500000, 1450000)],
      rail: box(7600000, 400000, 1100000, 1100000)
    },
    end: { title: box(480000, 3400000, 5600000, 900000), bodies: [] }
  },
  plain: {
    ...diagramLayouts,
    cover: {
      title: box(900000, 900000, 7344000, 900000),
      bodies: [box(900000, 2000000, 6000000, 520000)]
    },
    agenda: {
      title: box(900000, 400000, 7344000, 760000),
      bodies: [box(900000, 1260000, 7344000, 1500000), box(900000, 2900000, 7344000, 1500000)]
    },
    section: { title: box(900000, 2000000, 7344000, 800000), bodies: [] },
    bullets: {
      title: box(900000, 400000, 7344000, 760000),
      bodies: [box(900000, 1260000, 7344000, 3400000)]
    },
    columns: {
      title: box(900000, 360000, 7344000, 760000),
      bodies: [box(900000, 1220000, 3500000, 3400000), box(4700000, 1220000, 3500000, 3400000)]
    },
    comparison: {
      title: box(900000, 320000, 7344000, 760000),
      bodies: [box(900000, 1180000, 3600000, 3600000), box(4700000, 1180000, 3600000, 3600000)]
    },
    picture: {
      title: box(900000, 320000, 7344000, 760000),
      bodies: [box(900000, 4000000, 7344000, 700000)],
      extras: [
        { name: 'Picture', box: box(1800000, 1140000, 5500000, 2700000), type: 'pic', idx: '2' }
      ]
    },
    data: {
      title: box(900000, 280000, 7344000, 760000),
      bodies: [box(900000, 4100000, 7344000, 600000)],
      extras: [
        { name: 'Chart', box: box(900000, 1100000, 7344000, 2900000), type: 'chart', idx: '2' }
      ]
    },
    quote: {
      title: box(1200000, 1400000, 6700000, 1400000),
      bodies: [box(1200000, 3000000, 6750000, 1460000)]
    },
    end: { title: box(900000, 2100000, 7344000, 760000), bodies: [] }
  }
};

export const OFFICE_THEMES: Record<OfficeThemeId, ThemeSpec> = {
  briefing: {
    name: '商务汇报',
    paper: 'F7F4EF',
    ink: '1C2834',
    accent: '8C3A2F',
    layouts: themeLayouts.briefing
  },
  launch: {
    name: '科技发布',
    paper: '0E141B',
    ink: 'E8EEF4',
    accent: '3DDCFF',
    layouts: themeLayouts.launch
  },
  defense: {
    name: '学术答辩',
    paper: 'FFFFFF',
    ink: '1A1A1A',
    accent: '1F4E79',
    layouts: themeLayouts.defense
  },
  civic: {
    name: '政务',
    paper: 'FFF8F6',
    ink: '2B2B2B',
    accent: 'C00000',
    layouts: themeLayouts.civic
  },
  studio: {
    name: '创意',
    paper: 'FBF7F2',
    ink: '241C15',
    accent: 'E85D04',
    layouts: themeLayouts.studio
  },
  plain: {
    name: '极简',
    paper: 'FFFFFF',
    ink: '222222',
    accent: '444444',
    layouts: themeLayouts.plain
  }
};

function xml(parts: string[]): Uint8Array {
  return utf8Encode(parts.join(''));
}
function esc(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function shapeXml(
  id: number,
  name: string,
  box: Box,
  ph?: { type: string; idx?: string },
  text?: string,
  size = 18,
  paint?: 'accent1' | 'dk1' | 'lt2',
  geom: 'rect' | 'ellipse' = 'rect',
  opacity?: number
): string {
  const mark = ph ? `<p:ph type="${ph.type}"${ph.idx ? ` idx="${ph.idx}"` : ''}/>` : '';
  const latinFace = size >= 32 ? '+mj-lt' : '+mn-lt';
  const eaFace = size >= 32 ? '+mj-ea' : '+mn-ea';
  const body = text
    ? `<a:p><a:r><a:rPr lang="zh-CN" sz="${size * 100}"><a:solidFill><a:schemeClr val="dk1"/></a:solidFill><a:latin typeface="${latinFace}"/><a:ea typeface="${eaFace}"/></a:rPr><a:t>${esc(text)}</a:t></a:r></a:p>`
    : `<a:p><a:endParaRPr lang="zh-CN" sz="${size * 100}"/></a:p>`;
  const color =
    opacity === undefined
      ? `<a:schemeClr val="${paint}"/>`
      : `<a:schemeClr val="${paint}"><a:alpha val="${opacity}"/></a:schemeClr>`;
  const fill = paint ? `<a:solidFill>${color}</a:solidFill><a:ln><a:noFill/></a:ln>` : '';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/><p:cNvSpPr/><p:nvPr>${mark}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm><a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${fill}</p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${body}</p:txBody></p:sp>`;
}

/** Mask and crop live on the placeholder. The accent plate stays in front so an empty picture still shows. */
const pictureMask: Record<OfficeThemeId, { geom: string; crop: string }> = {
  briefing: { geom: 'roundRect', crop: 'l=8000,t=6000,r=8000,b=6000' },
  launch: { geom: 'rect', crop: 'l=0,t=12000,r=0,b=0' },
  defense: { geom: 'ellipse', crop: 'l=10000,t=10000,r=10000,b=10000' },
  civic: { geom: 'round2SameRect', crop: 'l=4000,t=4000,r=4000,b=4000' },
  studio: { geom: 'snip1Rect', crop: 'l=15000,t=0,r=0,b=8000' },
  plain: { geom: 'rect', crop: 'l=2000,t=2000,r=2000,b=2000' }
};

function mediaSlot(
  id: number,
  extra: { name: string; box: Box; type: string; idx: string },
  geom: string,
  crop?: string
): string {
  const described = crop ? ` descr="srcRect:${crop}"` : '';
  const ph = extra.type === 'pic' ? 'pic' : extra.type === 'tbl' ? 'tbl' : 'chart';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(extra.name)} Placeholder"${described}/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="${ph}" idx="${extra.idx}"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${extra.box.x}" y="${extra.box.y}"/><a:ext cx="${extra.box.cx}" cy="${extra.box.cy}"/></a:xfrm><a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>`;
}

const themeType = {
  briefing: { title: 32, body: 18 },
  launch: { title: 34, body: 16 },
  defense: { title: 28, body: 18 },
  civic: { title: 30, body: 20 },
  studio: { title: 35, body: 18 },
  plain: { title: 24, body: 16 }
} as const;

function layoutType(themeId: OfficeThemeId, layout: ThemeLayoutName) {
  const type = themeType[themeId];
  if (layout === 'canvas') return { ...type, body: 15 };
  return layout === 'figure' ? { ...type, title: 66 } : type;
}

function layoutXml(themeId: OfficeThemeId, name: ThemeLayoutName, spec: LayoutSpec): Uint8Array {
  const mask = pictureMask[themeId];
  const type = layoutType(themeId, name);
  const shapes = [
    ...(spec.marks ?? []).map((mark, i) =>
      shapeXml(
        40 + i,
        mark.name,
        mark.box,
        undefined,
        undefined,
        18,
        mark.paint,
        mark.geom,
        mark.opacity
      )
    ),
    shapeXml(2, 'Title', spec.title, { type: 'title' }, undefined, type.title),
    ...spec.bodies.map((box, index) =>
      shapeXml(
        3 + index,
        `Body ${index + 1}`,
        box,
        { type: 'body', idx: String(index + 1) },
        undefined,
        type.body
      )
    ),
    ...(spec.extras ?? []).flatMap((extra, index) => {
      const slot =
        extra.type === 'pic'
          ? name === 'exhibit'
            ? mediaSlot(10 + index * 2, extra, 'rect')
            : mediaSlot(10 + index * 2, extra, mask.geom, mask.crop)
          : extra.type === 'chart'
            ? mediaSlot(10 + index * 2, extra, 'rect') +
              mediaSlot(
                16 + index,
                { ...extra, name: 'Table', type: 'tbl', idx: name === 'exhibit' ? '4' : '3' },
                'rect'
              )
            : '';
      if (name === 'exhibit') return [slot];
      return [
        slot,
        shapeXml(11 + index * 2, extra.name, extra.box, undefined, undefined, 18, 'accent1')
      ].filter((item) => item !== '');
    }),
    ...(spec.rail ? [shapeXml(20, 'Rail', spec.rail, undefined, undefined, 18, 'accent1')] : [])
  ];
  return xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj">`,
    `<p:cSld name="${name}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`,
    shapes.join(''),
    `</p:spTree></p:cSld></p:sldLayout>`
  ]);
}

function themeXml(spec: ThemeSpec): Uint8Array {
  const color = (value: string) => `<a:srgbClr val="${value}"/>`;
  return xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${esc(spec.name)}">`,
    `<a:themeElements><a:clrScheme name="${esc(spec.name)}">`,
    `<a:dk1>${color(spec.ink)}</a:dk1><a:lt1>${color('FFFFFF')}</a:lt1><a:dk2>${color(spec.ink)}</a:dk2><a:lt2>${color(spec.paper)}</a:lt2>`,
    ...Object.entries(presentationAccentSlots(spec)).map(
      ([slot, hex]) => `<a:${slot}>${color(hex)}</a:${slot}>`
    ),
    `<a:hlink>${color(spec.accent)}</a:hlink><a:folHlink>${color(spec.ink)}</a:folHlink></a:clrScheme>`,
    `<a:fontScheme name="${esc(spec.name)}"><a:majorFont><a:latin typeface="${latin}"/><a:ea typeface="${eastAsia}"/><a:cs typeface="${latin}"/><a:font script="Hans" typeface="${eastAsia}"/><a:font script="Hant" typeface="${hant}"/></a:majorFont>`,
    `<a:minorFont><a:latin typeface="${latin}"/><a:ea typeface="${eastAsia}"/><a:cs typeface="${latin}"/><a:font script="Hans" typeface="${eastAsia}"/><a:font script="Hant" typeface="${hant}"/></a:minorFont></a:fontScheme>`,
    `<a:fmtScheme name="${esc(spec.name)}"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>`,
    `<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>`,
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>`,
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
  ]);
}

function themeTableStylesXml(themeId: OfficeThemeId): Uint8Array {
  const edge = (name: string, scheme = 'dk1', width = '12700') =>
    `<a:${name}><a:ln w="${width}" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="${scheme}"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:${name}>`;
  const none = (name: string) => `<a:${name}><a:ln><a:noFill/></a:ln></a:${name}>`;
  // DrawingML requires this sequence for both painted and empty borders.
  const sides = ['left', 'right', 'top', 'bottom', 'insideH', 'insideV'];
  const bordersWith = (painted: string[], color: string, width: string) =>
    sides.map((name) => (painted.includes(name) ? edge(name, color, width) : none(name))).join('');
  const headerFill =
    `<a:firstRow><a:tcTxStyle b="on"><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef><a:schemeClr val="lt1"/></a:tcTxStyle>` +
    `<a:tcStyle><a:fill><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:fill></a:tcStyle></a:firstRow>`;
  const headerLine =
    `<a:firstRow><a:tcTxStyle b="on"><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef><a:schemeClr val="dk1"/></a:tcTxStyle>` +
    `<a:tcStyle><a:tcBdr>${edge('bottom', 'accent1', '25400')}</a:tcBdr></a:tcStyle></a:firstRow>`;
  const band = `<a:band1H><a:tcStyle><a:fill><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="10000"/><a:lumOff val="90000"/></a:schemeClr></a:solidFill></a:fill></a:tcStyle></a:band1H>`;
  let borders = sides.map((name) => edge(name)).join('');
  let rows = `${band}${headerFill}`;
  if (themeId === 'launch') {
    borders = bordersWith(['top', 'bottom'], 'accent1', '25400');
    rows = headerLine;
  } else if (themeId === 'plain') {
    borders = bordersWith(['bottom'], 'dk1', '6350');
    rows = `<a:firstRow><a:tcTxStyle b="on"><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef><a:schemeClr val="dk1"/></a:tcTxStyle></a:firstRow>`;
  } else if (themeId === 'defense') {
    borders = bordersWith(['top', 'bottom'], 'dk1', '25400');
    rows = headerFill;
  } else if (themeId === 'studio') {
    borders = bordersWith(['left', 'right', 'top', 'bottom'], 'accent1', '25400');
    rows = headerFill;
  } else if (themeId === 'civic') {
    rows = `${band}<a:lastRow><a:tcStyle><a:tcBdr>${edge('top', 'accent1', '25400')}</a:tcBdr></a:tcStyle></a:lastRow>${headerFill}`;
  }
  return xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="${OFFICE_THEME_TABLE_STYLE}">`,
    `<a:tblStyle styleId="${OFFICE_THEME_TABLE_STYLE}" styleName="ThemeTable">`,
    `<a:wholeTbl><a:tcTxStyle><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef><a:schemeClr val="dk1"/></a:tcTxStyle>`,
    `<a:tcStyle><a:tcBdr>${borders}</a:tcBdr><a:fill><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:fill></a:tcStyle></a:wholeTbl>`,
    rows,
    `</a:tblStyle></a:tblStyleLst>`
  ]);
}

export function officeThemeParts(themeId: OfficeThemeId): Record<string, Uint8Array> {
  const spec = OFFICE_THEMES[themeId];
  const layoutOverrides = THEME_LAYOUTS.map(
    (_, index) =>
      `<Override PartName="/ppt/slideLayouts/slideLayout${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`
  ).join('');
  const layoutRels = THEME_LAYOUTS.map(
    (_, index) =>
      `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout${index + 1}.xml"/>`
  ).join('');
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
      `<Default Extension="xml" ContentType="application/xml"/>`,
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
      `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
      layoutOverrides,
      `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
      `<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>`,
      `</Types>`
    ]),
    '_rels/.rels': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>`,
      `</Relationships>`
    ]),
    'ppt/presentation.xml': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`,
      `<p:sldIdLst/>`,
      `<p:sldSz cx="9144000" cy="5143500"/>`,
      `<p:notesSz cx="6858000" cy="9144000"/>`,
      `</p:presentation>`
    ]),
    'ppt/_rels/presentation.xml.rels': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
      `<Relationship Id="rIdThemeTables" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>`,
      `</Relationships>`
    ]),
    'ppt/slideMasters/slideMaster1.xml': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
      `<p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="lt2"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`,
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`,
      `<p:sldLayoutIdLst>${THEME_LAYOUTS.map((_, index) => `<p:sldLayoutId id="${2147483649 + index}" r:id="rId${index + 1}"/>`).join('')}</p:sldLayoutIdLst>`,
      `</p:sldMaster>`
    ]),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      layoutRels,
      `<Relationship Id="rId${THEME_LAYOUTS.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>`,
      `</Relationships>`
    ]),
    'ppt/theme/theme1.xml': themeXml(spec),
    'ppt/tableStyles.xml': themeTableStylesXml(themeId)
  };
  THEME_LAYOUTS.forEach((name, index) => {
    const path = `ppt/slideLayouts/slideLayout${index + 1}.xml`;
    parts[path] = layoutXml(themeId, name, spec.layouts[name]);
    parts[`ppt/slideLayouts/_rels/slideLayout${index + 1}.xml.rels`] = xml([
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>`,
      `</Relationships>`
    ]);
  });
  return parts;
}

export function officeThemePackage(themeId: OfficeThemeId): Uint8Array {
  return zipFromParts(officeThemeParts(themeId));
}

function assertFits(box: Box, text: string, fontSizePt: number, layout: string): void {
  const element = { cxEmu: box.cx, cyEmu: box.cy, fontSize: fontSizePt, text } as ElementModel;
  const fit = textOccupancy(element, [{ text, fontSizePt }]);
  if (fit.estimatedMaxLines > 0 && fit.estimatedLines > fit.estimatedMaxLines)
    throw new OfficeError(
      'operationInvalid',
      `${layout} 的占位符放不下这段内容。请改版式或拆页，不要删掉内容。`
    );
}

export function presentationWithSlide(
  themeId: OfficeThemeId,
  layout: ThemeLayoutName,
  content: { title: string; bodies?: string[] },
  extra?: { name: string; text: string }
): Uint8Array {
  const spec = OFFICE_THEMES[themeId].layouts[layout];
  const type = layoutType(themeId, layout);
  const bodies = layout === 'swimlane' ? [] : (content.bodies ?? []);
  if (bodies.length > spec.bodies.length)
    throw new OfficeError(
      'operationInvalid',
      `${layout} 只有 ${spec.bodies.length} 个正文占位符。`
    );
  assertFits(spec.title, content.title, type.title, layout);
  bodies.forEach((text, index) => assertFits(spec.bodies[index]!, text, type.body, layout));
  const index = THEME_LAYOUTS.indexOf(layout);
  const shapes = [
    shapeXml(
      2,
      'Title',
      { x: 0, y: 0, cx: 0, cy: 0 },
      { type: 'title' },
      content.title,
      type.title
    ).replace(/<p:spPr>[\s\S]*?<\/p:spPr>/, '<p:spPr/>'),
    ...(layout === 'swimlane' ? [swimlaneShapes(spec.bodies[0]!, content.bodies ?? [])] : []),
    ...bodies.map((text, bodyIndex) =>
      shapeXml(
        3 + bodyIndex,
        `Body ${bodyIndex + 1}`,
        { x: 0, y: 0, cx: 0, cy: 0 },
        { type: 'body', idx: String(bodyIndex + 1) },
        text,
        type.body
      ).replace(/<p:spPr>[\s\S]*?<\/p:spPr>/, '<p:spPr/>')
    ),
    ...(extra
      ? [
          shapeXml(
            layout === 'swimlane' ? 50 : 30,
            extra.name,
            { x: 400000, y: 400000, cx: 2000000, cy: 400000 },
            undefined,
            extra.text,
            14
          )
        ]
      : [])
  ];
  const parts = officeThemeParts(themeId);
  parts['ppt/slides/slide1.xml'] = xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
    `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`,
    shapes.join(''),
    `</p:spTree></p:cSld></p:sld>`
  ]);
  parts['ppt/slides/_rels/slide1.xml.rels'] = xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout${index + 1}.xml"/>`,
    `</Relationships>`
  ]);
  const types = new TextDecoder().decode(parts['[Content_Types].xml']!);
  parts['[Content_Types].xml'] = utf8Encode(
    types.replace(
      '</Types>',
      `<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`
    )
  );
  const presRels = new TextDecoder().decode(parts['ppt/_rels/presentation.xml.rels']!);
  parts['ppt/_rels/presentation.xml.rels'] = utf8Encode(
    presRels.replace(
      '</Relationships>',
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`
    )
  );
  const pres = new TextDecoder().decode(parts['ppt/presentation.xml']!);
  parts['ppt/presentation.xml'] = utf8Encode(
    pres.replace('<p:sldIdLst/>', '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>')
  );
  return zipFromParts(parts);
}

/** Map absolute Title / Body shapes onto placeholders. Other shapes stay and are listed. */
export function convertLegacySlide(bytes: Uint8Array): {
  bytes: Uint8Array;
  mapped: string[];
  kept: string[];
} {
  const mapped: string[] = [];
  const kept: string[] = [];
  const xml = new TextDecoder().decode(bytes).replace(/<p:sp>[\s\S]*?<\/p:sp>/g, (shape) => {
    const name = /<p:cNvPr[^>]* name="([^"]*)"/.exec(shape)?.[1] ?? '';
    if (/<p:ph[\s/>]/.test(shape)) return shape;
    const body = /^Body (\d+)$/.exec(name);
    const title = /^Title\b/.test(name);
    if (!title && !body) {
      if (name) kept.push(name);
      return shape;
    }
    mapped.push(name);
    const mark = title
      ? '<p:nvPr><p:ph type="title"/></p:nvPr>'
      : `<p:nvPr><p:ph type="body" idx="${body![1]}"/></p:nvPr>`;
    return shape.replace(/<p:nvPr\s*\/>/, mark).replace(/<p:spPr>[\s\S]*?<\/p:spPr>/, '<p:spPr/>');
  });
  return { bytes: utf8Encode(xml), mapped, kept };
}

/** Map Title / Body shapes on every slide. Other shapes stay and are listed. */
export function convertLegacyParts(parts: Map<string, Uint8Array>): {
  mapped: string[];
  kept: string[];
} {
  const mapped: string[] = [];
  const kept: string[] = [];
  for (const name of [...parts.keys()]) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    const bytes = parts.get(name);
    if (!bytes) continue;
    const converted = convertLegacySlide(bytes);
    parts.set(name, converted.bytes);
    mapped.push(...converted.mapped);
    kept.push(...converted.kept);
  }
  return { mapped, kept };
}

const storedThemeHost: KernelHost = {
  sha256: () => 'stored-theme',
  inflate() {
    throw new OfficeError('packageInvalid', 'Theme packages are stored uncompressed.');
  }
};

export function storedPart(bytes: Uint8Array, name: string): Uint8Array {
  return readPartBytes(requireEntry(parseZip(bytes), name), storedThemeHost);
}

export function recolorStoredPart(
  bytes: Uint8Array,
  name: string,
  map: (xml: string) => string
): Uint8Array {
  const current = new TextDecoder().decode(storedPart(bytes, name));
  return writeZip(replaceZipParts(parseZip(bytes), { [name]: utf8Encode(map(current)) }).zip);
}

export function recolorOfficeTheme(bytes: Uint8Array, colors: ThemeColors): Uint8Array {
  return recolorStoredPart(bytes, 'ppt/theme/theme1.xml', (xml) => paintThemeXml(xml, colors));
}

function shippedThemeParts(
  themeId: OfficeThemeId,
  host: KernelHost | undefined
): Record<string, Uint8Array> {
  if (!host?.themePackage) throw new OfficeError('packageInvalid', '主题文件不在当前宿主里。');
  const zip = parseZip(host.themePackage(themeId));
  const incoming: Record<string, Uint8Array> = {};
  for (const entry of zip.entries) incoming[entry.name] = readPartBytes(entry, host);
  return incoming;
}

/** Replace master, layouts and theme on an open package. Placeholder text stays. */
export function rearrangeThemeParts(
  parts: Map<string, Uint8Array>,
  themeId: OfficeThemeId,
  variantId?: string,
  host?: KernelHost
): string[] {
  const incoming = shippedThemeParts(themeId, host);
  const colors = themeVariantColors(themeId, variantId);
  for (const [name, bytes] of Object.entries(incoming)) {
    if (
      name.startsWith('ppt/slideLayouts/') ||
      name.startsWith('ppt/slideMasters/') ||
      name.startsWith('ppt/theme/') ||
      name === 'ppt/tableStyles.xml'
    )
      parts.set(name, bytes);
  }
  const tableStyles = parts.get('ppt/tableStyles.xml');
  if (tableStyles) {
    const typesName = '[Content_Types].xml';
    const types = new TextDecoder().decode(parts.get(typesName) ?? new Uint8Array());
    if (!types.includes('/ppt/tableStyles.xml'))
      parts.set(
        typesName,
        utf8Encode(
          types.replace(
            '</Types>',
            '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/></Types>'
          )
        )
      );
    const relName = 'ppt/_rels/presentation.xml.rels';
    const rels = new TextDecoder().decode(parts.get(relName) ?? new Uint8Array());
    if (rels && !rels.includes('/tableStyles'))
      parts.set(
        relName,
        utf8Encode(
          rels.replace(
            '</Relationships>',
            '<Relationship Id="rIdThemeTables" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/></Relationships>'
          )
        )
      );
  }
  if (colors) {
    const theme = parts.get('ppt/theme/theme1.xml');
    if (theme)
      parts.set(
        'ppt/theme/theme1.xml',
        utf8Encode(paintThemeXml(new TextDecoder().decode(theme), colors))
      );
  }
  const unmatched: string[] = [];
  for (const [name, bytes] of parts) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    for (const shape of elementsByNs(parseXml(bytes), NS.presentation, 'sp')) {
      const nvPr = elementsByNs(shape, NS.presentation, 'nvPr')[0];
      if (nvPr && elementsByNs(nvPr, NS.presentation, 'ph')[0]) continue;
      const id = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
      if (!id || attr(id, 'id') === '1') continue;
      unmatched.push(attr(id, 'name') ?? name);
    }
  }
  adoptLayoutTypeSize(parts);
  adoptChartStyle(parts, themeId);
  unmatched.push(...realignSlideMedia(parts));
  return unmatched;
}

function adoptChartStyle(parts: Map<string, Uint8Array>, themeId: OfficeThemeId): void {
  const style = String(officeChartStyle(OFFICE_THEMES[themeId].name));
  for (const [name, bytes] of parts) {
    if (!/^ppt\/charts\/chart\d+\.xml$/.test(name)) continue;
    const xml = new TextDecoder().decode(bytes);
    const updated = xml.replace(/<c:style val="\d+"\/>/g, `<c:style val="${style}"/>`);
    if (updated !== xml) parts.set(name, utf8Encode(updated));
  }
}

/** Replace master, layouts and theme. Placeholder text stays; free shapes are listed. */
export function rearrangeTheme(
  document: Uint8Array,
  themeId: OfficeThemeId,
  host: KernelHost
): { bytes: Uint8Array; unmatched: string[] } {
  const opened = openDocument(document, host);
  const unmatched = rearrangeThemeParts(opened.parts, themeId, undefined, host);
  return { bytes: zipFromParts(Object.fromEntries(opened.parts)), unmatched };
}
