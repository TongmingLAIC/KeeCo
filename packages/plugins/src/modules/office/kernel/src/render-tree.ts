import type { DocumentModel } from './model.js';
import {
  chartHasUnsupportedType,
  parseChart,
  parseSmartArt,
  type DisplayChart,
  type DisplaySmartArt
} from './render-chart.js';
import { fontsFromParts, type EmbeddedFontMetrics } from './render-font.js';
import { renderMetafile } from './render-metafile.js';
import { attr, directChildren, elementsByNs, NS, parseXml, type XmlElement } from './xml.js';

// High-fidelity render tree. The slide, layout, master and theme resolve into
// one inheritance chain; editors keep targeting the same stable element IDs.

export type { DisplayAlign, DisplayRun, DisplayBullet, DisplayParagraph } from './text-layout.js';
import {
  paragraphLineHeight,
  paragraphSize,
  wrapParagraph,
  type DisplayParagraph,
  type DisplayRun,
  type DisplayAlign,
  type DisplayBullet
} from './text-layout.js';
export { paragraphLineHeight, paragraphSize, wrapParagraph, advanceText } from './text-layout.js';

export interface DisplayCrop {
  l: number;
  t: number;
  r: number;
  b: number;
}

export interface DisplayFill {
  kind: 'none' | 'solid' | 'gradient' | 'image' | 'pattern';
  color?: string | undefined;
  stops?: Array<{ offset: number; color: string }>;
  angleDeg?: number;
  imageUrl?: string | undefined;
  crop?: DisplayCrop | undefined;
  tile?: { scaleX: number; scaleY: number } | undefined;
  pattern?: { preset: string; foreground: string; background: string };
}

/** One table-cell edge: a stroke colour, width in px, and optional dash pattern. */
export interface DisplayEdge {
  color: string;
  width: number;
  dash?: string | undefined;
}

export interface DisplayTableCell {
  x: number;
  y: number;
  width: number;
  height: number;
  fill?: string | undefined;
  stroke?: string | undefined;
  /** Per-edge borders from tcPr lnL/lnR/lnT/lnB. Each entry carries the edge
   *  colour and its stroke width (px) plus an optional dash pattern; `color`
   *  'none' suppresses that edge. Absent when the cell sets no ln* at all, in
   *  which case the renderer keeps the default table grid. */
  edges?:
    | {
        top?: DisplayEdge;
        right?: DisplayEdge;
        bottom?: DisplayEdge;
        left?: DisplayEdge;
      }
    | undefined;
  /** Vertical text anchor from tcPr@anchor; defaults to top when absent. */
  anchor?: 't' | 'ctr' | 'b' | undefined;
  /** Text insets from tcPr@marL/marR/marT/marB in px; absent uses the default. */
  insetL?: number | undefined;
  insetR?: number | undefined;
  insetT?: number | undefined;
  insetB?: number | undefined;
  /** Vertical cell text from tcPr@vert; absent is horizontal. */
  vert?: 'vert' | 'vert270' | 'eaVert' | undefined;
  paragraphs: DisplayParagraph[];
}

export interface DisplayTable {
  columns: number[];
  rows: Array<{ height: number; cells: DisplayTableCell[] }>;
}

export interface DisplayLine {
  color: string;
  width: number;
  dash?: string | undefined;
  /** a:ln@cap: 'round' | 'square' | 'flat'. */
  cap?: 'round' | 'square' | 'flat' | undefined;
  /** a:ln join element: 'round' (a:round), 'bevel' (a:bevel) or 'miter' (a:miter). */
  join?: 'round' | 'bevel' | 'miter' | undefined;
}

export interface DisplayItem {
  elementId: string;
  kind: 'shape' | 'picture' | 'graphicFrame' | 'group' | 'unknown';
  name: string;
  decoration?: boolean | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg?: number | undefined;
  flipH?: boolean | undefined;
  flipV?: boolean | undefined;
  shapePath?: string | undefined;
  triangleStart?: boolean | undefined;
  triangleEnd?: boolean | undefined;
  /** Arrowhead marker size (a:headEnd/tailEnd @w/@len) as SVG px width/length. */
  arrowStartSize?: { width: number; length: number } | undefined;
  arrowEndSize?: { width: number; length: number } | undefined;
  fill?: DisplayFill | undefined;
  line?: DisplayLine | undefined;
  paragraphs?: DisplayParagraph[];
  body?:
    | {
        anchor: 't' | 'ctr' | 'b';
        insetL: number;
        insetT: number;
        insetR: number;
        insetB: number;
        autofitScale: number;
        /** bodyPr@vert; when "vert" glyphs rotate 90° clockwise (vertical box). */
        vert?: 'vert' | 'vert270' | 'eaVert' | undefined;
      }
    | undefined;
  table?: DisplayTable | undefined;
  imageUrl?: string | undefined;
  crop?: DisplayCrop | undefined;
  /** Picture brightness/contrast adjustment (a:lum) as percent offsets. */
  lum?: { brightness: number; contrast: number } | undefined;
  /** Picture transparency in percent (a:blip/a:alphaModFix), when faded. */
  transparency?: number | undefined;
  /** True when the picture is rendered in grayscale (a:blip/a:grayscl). */
  grayscale?: boolean | undefined;
  shadow?: { dx: number; dy: number; blur: number; color: string } | undefined;
  glow?: { blur: number; color: string } | undefined;
  softEdge?: number | undefined;
  missingMedia?: boolean | undefined;
  vectorSvg?: { viewBox: string; body: string } | undefined;
  chart?: boolean | undefined;
  chartView?: DisplayChart | undefined;
  smartArt?: boolean | undefined;
  smartArtView?: DisplaySmartArt | undefined;
  overflow?: boolean | undefined;
  textOccupancyRatio?: number | undefined;
}

export type RenderProfile = 'high-fidelity-vector';

export interface DisplayList {
  slideId: string;
  width: number;
  height: number;
  items: DisplayItem[];
  profile: RenderProfile;
  backgroundColor?: string;
  backgroundImage?: string;
  backgroundFill?: DisplayFill;
  /** F3 tree coverage: every modeled element is represented. */
  coverage: { total: number; rendered: number; missing: string[] };
  /** Visual features this profile did not draw. Never silently drop them. */
  unsupportedVisuals: string[];
  fonts?: EmbeddedFontMetrics[];
}

export type RenderTree = DisplayList;

const EMU_PER_PX = 9525;
const px = (emu: number) => emu / EMU_PER_PX;
/** PowerPoint's default per-level indent step when no master marL applies. */
const DEFAULT_LEVEL_MARL_EMU = 342900;

// ---------------------------------------------------------------------------
// Package part navigation

type PartMap = Map<string, Uint8Array>;

const RELS_NS = NS.packageRelationships;
const relType = (name: string) => `${NS.relationships}/${name}`;

interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

function relsFor(parts: PartMap, partName: string): Relationship[] {
  const slash = partName.lastIndexOf('/');
  const relsName = `${partName.slice(0, slash)}/_rels/${partName.slice(slash + 1)}.rels`;
  const bytes = parts.get(relsName);
  if (!bytes) return [];
  return elementsByNs(parseXml(bytes), RELS_NS, 'Relationship').map((node) => ({
    id: attr(node, 'Id') ?? '',
    type: attr(node, 'Type') ?? '',
    target: attr(node, 'Target') ?? '',
    external: attr(node, 'TargetMode') === 'External'
  }));
}

function resolveTarget(source: string, target: string): string {
  const path = target.startsWith('/')
    ? target.slice(1)
    : source.slice(0, source.lastIndexOf('/') + 1) + target;
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function relatedById(
  parts: PartMap,
  source: string,
  id: string | undefined
): Uint8Array | undefined {
  if (!id) return undefined;
  const relation = relsFor(parts, source).find((item) => item.id === id && !item.external);
  if (!relation) return undefined;
  return parts.get(resolveTarget(source, relation.target));
}

// ---------------------------------------------------------------------------
// Color engine: scheme resolution plus the transform stack

interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

const hex2 = (value: string, index: number) => Number.parseInt(value.slice(index, index + 2), 16);

function toRgb(hex: string, alpha = 1): Rgb {
  return { r: hex2(hex, 0), g: hex2(hex, 2), b: hex2(hex, 4), a: alpha };
}

const clamp = (value: number, min = 0, max = 255) => Math.min(max, Math.max(min, value));

const css = (color: Rgb | undefined): string | undefined =>
  color === undefined
    ? undefined
    : color.a >= 1
      ? `#${[color.r, color.g, color.b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`
      : `rgba(${Math.round(color.r)},${Math.round(color.g)},${Math.round(color.b)},${color.a.toFixed(3)})`;

const NAMED_COLORS: Record<string, string> = {
  black: '000000',
  white: 'FFFFFF',
  red: 'FF0000',
  green: '008000',
  blue: '0000FF',
  yellow: 'FFFF00',
  gray: '808080',
  grey: '808080',
  orange: 'FFA500',
  purple: '800080',
  silver: 'C0C0C0',
  lime: '00FF00',
  maroon: '800000',
  navy: '000080',
  olive: '808000',
  teal: '008080',
  aqua: '00FFFF',
  cyan: '00FFFF',
  fuchsia: 'FF00FF',
  magenta: 'FF00FF',
  brown: 'A52A2A',
  gold: 'FFD700',
  pink: 'FFC0CB'
};

interface ThemeContext {
  scheme: Record<string, string>;
  clrMap: Record<string, string>;
  majorLatin: string;
  majorEa: string;
  minorLatin: string;
  minorEa: string;
}

function resolveSchemeSlot(theme: ThemeContext, slot: string): string | undefined {
  const mapped = theme.clrMap[slot] ?? slot;
  const key =
    mapped === 'tx1'
      ? 'dk1'
      : mapped === 'bg1'
        ? 'lt1'
        : mapped === 'tx2'
          ? 'dk2'
          : mapped === 'bg2'
            ? 'lt2'
            : mapped;
  return theme.scheme[key];
}

function childColor(node: XmlElement | undefined, theme: ThemeContext, depth = 0): Rgb | undefined {
  if (!node || depth > 8) return undefined;
  const local = node.localName;
  if (node.ns === NS.drawing) {
    if (local === 'srgbClr') {
      const value = attr(node, 'val') ?? '';
      return /^[0-9a-fA-F]{6}$/.test(value) ? applyTransforms(node, toRgb(value)) : undefined;
    }
    if (local === 'sysClr') {
      const raw = (attr(node, 'val') ?? '').toLowerCase();
      const mapped =
        raw === 'windowtext'
          ? '000000'
          : raw === 'window'
            ? 'FFFFFF'
            : (attr(node, 'lastClr') ?? '000000');
      return applyTransforms(node, toRgb(/^[0-9a-fA-F]{6}$/.test(mapped) ? mapped : '000000'));
    }
    if (local === 'prstClr') {
      const hex = NAMED_COLORS[(attr(node, 'val') ?? '').toLowerCase()];
      return hex ? applyTransforms(node, toRgb(hex)) : undefined;
    }
    if (local === 'schemeClr') {
      const hex = resolveSchemeSlot(theme, attr(node, 'val') ?? '');
      return hex ? applyTransforms(node, toRgb(hex)) : undefined;
    }
  }
  // Fill containers (solidFill, buClr, fgClr, …) hold exactly one color child.
  for (const child of node.children) {
    if (child.kind === 'element') {
      const resolved = childColor(child, theme, depth + 1);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

function applyTransforms(node: XmlElement, base: Rgb): Rgb {
  let color = { ...base };
  for (const child of node.children) {
    if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
    const percent = () => Number(attr(child, 'val') ?? '0') / 100000;
    switch (child.localName) {
      case 'alpha':
      case 'alphaMod':
        color = { ...color, a: clamp(color.a * percent(), 0, 1) };
        break;
      case 'shade':
        color = {
          r: clamp(color.r * percent()),
          g: clamp(color.g * percent()),
          b: clamp(color.b * percent()),
          a: color.a
        };
        break;
      case 'tint': {
        const value = percent();
        color = {
          r: clamp(color.r * value + 255 * (1 - value)),
          g: clamp(color.g * value + 255 * (1 - value)),
          b: clamp(color.b * value + 255 * (1 - value)),
          a: color.a
        };
        break;
      }
      case 'lumMod':
      case 'lumOff': {
        const [h, s, l] = rgbToHsl(color);
        const value = percent();
        const next = child.localName === 'lumMod' ? clamp(l * value, 0, 1) : clamp(l + value, 0, 1);
        color = { ...hslToRgb(h, s, next), a: color.a };
        break;
      }
      default:
        break;
    }
  }
  return color;
}

function rgbToHsl(color: Rgb): [number, number, number] {
  const r = color.r / 255,
    g = color.g / 255,
    b = color.b / 255;
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return [0, 0, l];
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / delta + 2) / 6;
  else h = ((r - g) / delta + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) {
    const value = Math.round(l * 255);
    return { r: value, g: value, b: value, a: 1 };
  }
  const hue = (p: number, q: number, t: number) => {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: Math.round(hue(p, q, h + 1 / 3) * 255),
    g: Math.round(hue(p, q, h) * 255),
    b: Math.round(hue(p, q, h - 1 / 3) * 255),
    a: 1
  };
}

// ---------------------------------------------------------------------------
// Fill and line parsing

function parseFill(
  parent: XmlElement | undefined,
  theme: ThemeContext,
  parts?: PartMap,
  sourcePart?: string,
  visuals?: Set<string>
): DisplayFill | undefined {
  if (!parent) return undefined;
  const solid = directChildren(parent, NS.drawing, 'solidFill')[0];
  if (solid) return { kind: 'solid', color: css(childColor(solid, theme)) };
  const gradient = directChildren(parent, NS.drawing, 'gradFill')[0];
  if (gradient) {
    const stops = directChildren(gradient, NS.drawing, 'gsLst')[0];
    const list = (stops ? directChildren(stops, NS.drawing, 'gs') : [])
      .map((stop) => ({
        offset: Number(attr(stop, 'pos') ?? '0') / 100000,
        color: css(childColor(stop, theme))
      }))
      .filter((stop): stop is { offset: number; color: string } => Boolean(stop.color))
      .sort((left, right) => left.offset - right.offset);
    const linear = directChildren(gradient, NS.drawing, 'lin')[0];
    if (list.length >= 2) {
      return {
        kind: 'gradient',
        stops: list,
        angleDeg: linear ? Number(attr(linear, 'ang') ?? '0') / 60000 : 0
      };
    }
  }
  const blip = directChildren(parent, NS.drawing, 'blipFill')[0];
  if (blip && parts && sourcePart) {
    const imageUrl = embeddedImage(parts, sourcePart, blip, visuals);
    if (imageUrl) {
      const tile = directChildren(blip, NS.drawing, 'tile')[0];
      return {
        kind: 'image',
        imageUrl,
        crop: srcRectOf(blip),
        tile: tile
          ? {
              scaleX: Math.max(0.05, Number(attr(tile, 'sx') ?? '100000') / 100000),
              scaleY: Math.max(0.05, Number(attr(tile, 'sy') ?? '100000') / 100000)
            }
          : undefined
      };
    }
  }
  const pattern = directChildren(parent, NS.drawing, 'pattFill')[0];
  if (pattern) {
    const foreground = css(childColor(directChildren(pattern, NS.drawing, 'fgClr')[0], theme));
    const background = css(childColor(directChildren(pattern, NS.drawing, 'bgClr')[0], theme));
    if (foreground && background) {
      return {
        kind: 'pattern',
        pattern: { preset: attr(pattern, 'prst') ?? 'dot', foreground, background }
      };
    }
  }
  if (directChildren(parent, NS.drawing, 'noFill').length) return { kind: 'none' };
  return undefined;
}

function srcRectOf(host: XmlElement): DisplayCrop | undefined {
  const rect = elementsByNs(host, NS.drawing, 'srcRect')[0];
  if (!rect) return undefined;
  const read = (name: string) => Number(attr(rect, name) ?? '0') / 100000;
  const crop = { l: read('l'), t: read('t'), r: read('r'), b: read('b') };
  if (crop.l === 0 && crop.t === 0 && crop.r === 0 && crop.b === 0) return undefined;
  return crop;
}

/** a:blip/a:lum brightness and contrast, as percent offsets (OOXML 1/1000 of a
 *  percent), when the picture carries a non-zero adjustment. */
function lumOf(host: XmlElement): { brightness: number; contrast: number } | undefined {
  const blip = elementsByNs(host, NS.drawing, 'blip')[0];
  const lum = blip && directChildren(blip, NS.drawing, 'lum')[0];
  if (!lum) return undefined;
  const read = (name: string) => Math.round(Number(attr(lum, name) ?? '0') / 1000);
  const brightness = read('bright'),
    contrast = read('contrast');
  return brightness || contrast ? { brightness, contrast } : undefined;
}

/** a:blip/a:alphaModFix transparency as a percent, when the picture is faded.
 *  amt is the remaining opacity, so 75000 reads as 25% transparent. */
function transparencyOf(host: XmlElement): number | undefined {
  const blip = elementsByNs(host, NS.drawing, 'blip')[0];
  const alpha = blip && directChildren(blip, NS.drawing, 'alphaModFix')[0];
  if (!alpha) return undefined;
  const amt = Number(attr(alpha, 'amt') ?? '100000');
  const transparency = Math.round((100000 - amt) / 1000);
  return transparency > 0 ? transparency : undefined;
}

/** True when the picture carries a:blip/a:grayscl. */
function grayscaleOf(host: XmlElement): boolean | undefined {
  const blip = elementsByNs(host, NS.drawing, 'blip')[0];
  return blip && directChildren(blip, NS.drawing, 'grayscl')[0] ? true : undefined;
}

// a:prstDash values are multipliers of the line width in the schema; the
// renderer only needs a stable, visible pattern, so each preset maps to a
// fixed gap sequence expressed in user units.
const DASH_PATTERNS: Record<string, string> = {
  solid: '',
  dash: '4 3',
  dot: '1 3',
  sysDash: '3 1',
  sysDot: '1 1',
  sysDashDot: '3 1 1 1',
  sysDashDotDot: '3 1 1 1 1 1',
  lgDash: '8 3',
  lgDashDot: '8 3 1 3',
  lgDashDotDot: '8 3 1 3 1 3'
};

/** Every a:headEnd/a:tailEnd type except "none" draws an arrowhead. */
const ARROW_END_TYPES = new Set(['triangle', 'arrow', 'stealth', 'diamond', 'oval']);
function isArrowEnd(end: XmlElement): boolean {
  const type = attr(end, 'type');
  return type !== undefined && ARROW_END_TYPES.has(type);
}

/** a:headEnd/a:tailEnd @w/@len (sm/med/lg) scale the marker box. */
const ARROW_SIZE_PX: Record<string, number> = { sm: 3, med: 4, lg: 6 };
function arrowSize(end: XmlElement | undefined): { width: number; length: number } | undefined {
  if (!end) return undefined;
  const width = ARROW_SIZE_PX[attr(end, 'w') ?? ''];
  const length = ARROW_SIZE_PX[attr(end, 'len') ?? ''];
  if (width === undefined && length === undefined) return undefined;
  return { width: width ?? 4, length: length ?? 4 };
}

function parseLine(parent: XmlElement | undefined, theme: ThemeContext): DisplayLine | undefined {
  const ln = parent && directChildren(parent, NS.drawing, 'ln')[0];
  if (!ln || directChildren(ln, NS.drawing, 'noFill').length) return undefined;
  const color = css(childColor(ln, theme));
  if (!color) return undefined;
  const dash = directChildren(ln, NS.drawing, 'prstDash')[0];
  const dashValue = dash && attr(dash, 'val');
  const pattern = dashValue === undefined ? undefined : DASH_PATTERNS[dashValue];
  // a:ln@cap is 'rnd' | 'sq' | 'flat'; map to the CSS stroke-linecap names.
  const CAP: Record<string, NonNullable<DisplayLine['cap']>> = {
    rnd: 'round',
    sq: 'square',
    flat: 'flat'
  };
  const cap = CAP[attr(ln, 'cap') ?? ''];
  // The line join is a child element: a:round / a:bevel / a:miter.
  const join = (['round', 'bevel', 'miter'] as const).find(
    (name) => directChildren(ln, NS.drawing, name).length > 0
  );
  return {
    color,
    width: Math.max(0.5, px(Number(attr(ln, 'w') ?? '12700'))),
    ...(pattern ? { dash: pattern } : {}),
    ...(cap ? { cap } : {}),
    ...(join ? { join } : {})
  };
}

// Connectors and bare lines are legitimately zero-height or zero-width; the
// extent guard below must not drop them.
const LINE_PRESETS = new Set([
  'line',
  'straightConnector1',
  'straightConnector2',
  'straightConnector3',
  'bentConnector2',
  'bentConnector3',
  'bentConnector4',
  'bentConnector5',
  'curvedConnector2',
  'curvedConnector3',
  'curvedConnector4',
  'curvedConnector5'
]);

// ---------------------------------------------------------------------------
// Placeholder matching and the slide → layout → master → theme style chain

interface PhRef {
  type?: string | undefined;
  idx?: string | undefined;
}

function phOf(shape: XmlElement): PhRef | undefined {
  const ph = elementsByNs(shape, NS.presentation, 'ph')[0];
  if (!ph) return undefined;
  return { type: attr(ph, 'type'), idx: attr(ph, 'idx') };
}

function matchesPh(candidate: PhRef, target: PhRef): boolean {
  const typed = (value: string | undefined) =>
    value !== undefined && value !== 'body' && value !== 'subTitle';
  if (typed(candidate.type) || typed(target.type)) return candidate.type === target.type;
  return (candidate.idx ?? '0') === (target.idx ?? '0');
}

function findPhShape(root: XmlElement | undefined, target: PhRef): XmlElement | undefined {
  if (!root) return undefined;
  const candidates = [
    ...elementsByNs(root, NS.presentation, 'sp'),
    ...elementsByNs(root, NS.presentation, 'pic'),
    ...elementsByNs(root, NS.presentation, 'graphicFrame')
  ];
  return candidates.find((shape) => {
    const ph = phOf(shape);
    return ph !== undefined && matchesPh(ph, target);
  });
}

const LEVEL_PROPERTIES = (level: number) => `lvl${Math.min(9, Math.max(1, level + 1))}pPr`;

interface LevelStyle {
  pPr?: XmlElement | undefined;
  defRPr?: XmlElement | undefined;
}

function levelStyleFrom(parent: XmlElement | undefined, level: number): LevelStyle {
  if (!parent) return {};
  const node = directChildren(parent, NS.drawing, LEVEL_PROPERTIES(level))[0];
  return { pPr: node, defRPr: node && directChildren(node, NS.drawing, 'defRPr')[0] };
}

interface StyleChain {
  levels: LevelStyle[];
}

const MASTER_STYLE_KEY: Record<string, string> = {
  title: 'titleStyle',
  ctrTitle: 'titleStyle',
  body: 'bodyStyle',
  subTitle: 'bodyStyle'
};

function buildChain(
  slide: XmlElement,
  layout: XmlElement | undefined,
  master: XmlElement | undefined,
  ph: PhRef | undefined
): StyleChain {
  const layoutShape = ph && layout ? findPhShape(layout, ph) : undefined;
  const masterShape = ph && master ? findPhShape(master, ph) : undefined;
  const collect = (shape: XmlElement | undefined): XmlElement | undefined => {
    const txBody = shape && elementsByNs(shape, NS.presentation, 'txBody')[0];
    return txBody ? directChildren(txBody, NS.presentation, 'lstStyle')[0] : undefined;
  };
  const slideList = collect(slide);
  const layoutList = collect(layoutShape);
  const masterList = collect(masterShape);
  const key = ph?.type ? (MASTER_STYLE_KEY[ph.type] ?? 'otherStyle') : 'otherStyle';
  const styles = master && elementsByNs(master, NS.presentation, 'txStyles')[0];
  const themeSource = styles && directChildren(styles, NS.presentation, key)[0];
  const levels: LevelStyle[] = [];
  for (let level = 0; level < 9; level += 1) {
    const slideLevel = levelStyleFrom(slideList, level);
    const layoutLevel = levelStyleFrom(layoutList, level);
    const masterLevel = levelStyleFrom(masterList, level);
    const themeLevel = levelStyleFrom(themeSource, level);
    levels.push({
      pPr: slideLevel.pPr ?? layoutLevel.pPr ?? masterLevel.pPr ?? themeLevel.pPr,
      defRPr: slideLevel.defRPr ?? layoutLevel.defRPr ?? masterLevel.defRPr ?? themeLevel.defRPr
    });
  }
  return { levels };
}

// ---------------------------------------------------------------------------
// Text run and paragraph resolution

function sanitizeFont(name: string): string {
  return name.replace(/["'<>[\]]/g, '').trim() || 'Arial';
}

const SYMBOL_BULLETS: Record<string, string> = {
  q: '●',
  l: '●',
  n: '■',
  u: '◆',
  v: '◇',
  p: '○',
  '§': '■'
};

function mapSymbolBullet(char: string, font?: string): string {
  const family = (font ?? '').toLowerCase();
  if (!family.includes('wingdings') && !family.includes('webdings') && !family.includes('symbol')) {
    return char || '•';
  }
  return SYMBOL_BULLETS[char] ?? (char && char !== 'q' ? char : '•');
}

function spacingRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1.15;
  const ratio = value > 1000 ? value / 100000 : value > 20 ? value / 100 : value;
  return Math.min(3, Math.max(0.85, ratio));
}

function runProperties(
  node: XmlElement | undefined,
  theme: ThemeContext,
  fallback: {
    sizePt: number;
    color?: string | undefined;
    latin: string;
    ea: string;
    characterSpacingPt?: number | undefined;
    highlightColor?: string | undefined;
  }
): DisplayRun {
  const run: DisplayRun = {
    text: '',
    ...(fallback.highlightColor !== undefined ? { highlightColor: fallback.highlightColor } : {}),
    ...(fallback.characterSpacingPt !== undefined
      ? { characterSpacingPt: fallback.characterSpacingPt }
      : {}),
    fontSizePt: fallback.sizePt,
    color: fallback.color,
    latin: sanitizeFont(fallback.latin),
    ea: sanitizeFont(fallback.ea)
  };
  if (node) {
    const size = attr(node, 'sz');
    if (size) {
      const value = Number(size) / 100;
      if (value > 0 && value <= 720) run.fontSizePt = value;
    }
    const spacing = attr(node, 'spc');
    if (spacing !== undefined && Number.isFinite(Number(spacing)))
      run.characterSpacingPt = Number(spacing) / 100;
    const highlight = directChildren(node, NS.drawing, 'highlight')[0];
    if (highlight) {
      const alphaZero = elementsByNs(highlight, NS.drawing, 'alpha').some(
        (alpha) => attr(alpha, 'val') === '0'
      );
      const color = alphaZero ? 'transparent' : css(childColor(highlight, theme));
      if (color) run.highlightColor = color;
    }
    // b/i are ST_OnOff: "1"/"true"/"on" are on, "0"/"false"/"off" are off.
    // Table styles spell these as b="on", so matching only "1" drops headers.
    const onOff = (value: string) => value === '1' || value === 'true' || value === 'on';
    const bold = attr(node, 'b');
    if (bold !== undefined) run.bold = onOff(bold);
    const italic = attr(node, 'i');
    if (italic !== undefined) run.italic = onOff(italic);
    const underline = attr(node, 'u');
    if (underline !== undefined) run.underline = underline !== 'none';
    const strike = attr(node, 'strike');
    if (strike !== undefined) run.strike = strike !== 'noStrike' && strike !== 'none';
    const baselineText = attr(node, 'baseline');
    const baseline = baselineText === undefined ? undefined : Number(baselineText);
    if (baseline !== undefined && Number.isInteger(baseline) && Math.abs(baseline) <= 100000) {
      run.baseline = baseline;
      if (baseline !== 0) run.fontSizePt *= 0.65;
    }
    const fill = directChildren(node, NS.drawing, 'solidFill')[0];
    if (fill) {
      const color = css(childColor(fill, theme));
      if (color) run.color = color;
    }
    const latin = directChildren(node, NS.drawing, 'latin')[0];
    if (latin && attr(latin, 'typeface')) run.latin = sanitizeFont(attr(latin, 'typeface')!);
    const ea = directChildren(node, NS.drawing, 'ea')[0];
    if (ea && attr(ea, 'typeface')) run.ea = sanitizeFont(attr(ea, 'typeface')!);
  }
  return run;
}

function runText(node: XmlElement): string {
  return elementsByNs(node, NS.drawing, 't')
    .map((item) =>
      item.children
        .filter((child) => child.kind === 'text')
        .map((child) => child.text)
        .join('')
    )
    .join('');
}

interface TextDefaults {
  highlightColor?: string | undefined;
  characterSpacingPt?: number | undefined;
  sizePt: number;
  color?: string | undefined;
  latin: string;
  ea: string;
}

const TITLE_PH = new Set(['title', 'ctrTitle', 'subTitle']);
const PROMPT_PLACEHOLDER_TYPES = new Set(['title', 'ctrTitle', 'subTitle', 'body', 'obj']);

const ALIGNMENTS: Record<string, DisplayAlign> = {
  l: 'left',
  ctr: 'center',
  r: 'right',
  just: 'justify',
  dist: 'distribute'
};

function paragraphOf(
  paragraph: XmlElement,
  chain: StyleChain,
  theme: ThemeContext,
  defaults: TextDefaults,
  phType: string | undefined,
  slideNumber?: number
): DisplayParagraph {
  const pPr = directChildren(paragraph, NS.drawing, 'pPr')[0];
  const levelValue = pPr && attr(pPr, 'lvl') !== undefined ? Number(attr(pPr, 'lvl')) : 0;
  const level = Math.min(8, Math.max(0, levelValue));
  const chainLevel = chain.levels[level];
  const sources: XmlElement[] = [pPr, chainLevel?.pPr].filter((item): item is XmlElement =>
    Boolean(item)
  );
  const attrFrom = (name: string): string | undefined => {
    for (const node of sources) {
      const value = attr(node, name);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  // defRPr chain: the paragraph's own defRPr, then the resolved level defRPr.
  const ownDefRPr = pPr && directChildren(pPr, NS.drawing, 'defRPr')[0];
  const defRPr = ownDefRPr ?? chainLevel?.defRPr;
  const fonts = TITLE_PH.has(phType ?? '')
    ? { latin: theme.majorLatin, ea: theme.majorEa }
    : { latin: theme.minorLatin, ea: theme.minorEa };
  const inheritedSpacing =
    (ownDefRPr && attr(ownDefRPr, 'spc')) ?? (chainLevel?.defRPr && attr(chainLevel.defRPr, 'spc'));
  const inheritedHighlight =
    (ownDefRPr && directChildren(ownDefRPr, NS.drawing, 'highlight')[0]) ??
    (chainLevel?.defRPr && directChildren(chainLevel.defRPr, NS.drawing, 'highlight')[0]);
  const inheritedHighlightColor =
    inheritedHighlight &&
    (elementsByNs(inheritedHighlight, NS.drawing, 'alpha').some(
      (alpha) => attr(alpha, 'val') === '0'
    )
      ? 'transparent'
      : css(childColor(inheritedHighlight, theme)));
  const base: TextDefaults = {
    ...(inheritedHighlightColor ? { highlightColor: inheritedHighlightColor } : {}),
    ...(inheritedSpacing !== undefined && Number.isFinite(Number(inheritedSpacing))
      ? { characterSpacingPt: Number(inheritedSpacing) / 100 }
      : {}),
    sizePt: defaults.sizePt,
    color: defaults.color,
    latin: defaults.latin || fonts.latin,
    ea: defaults.ea || fonts.ea
  };
  const runs: DisplayRun[] = [];
  for (const child of paragraph.children) {
    if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
    if (child.localName === 'br') {
      const resolved = runProperties(
        directChildren(child, NS.drawing, 'rPr')[0] ?? defRPr,
        theme,
        base
      );
      resolved.text = '\n';
      runs.push(resolved);
      continue;
    }
    if (child.localName === 'fld') {
      // A slide-number field (a:fld type="slidenum") shows the slide's position
      // in the deck; other fields keep their cached text.
      const resolved = runProperties(
        directChildren(child, NS.drawing, 'rPr')[0] ?? defRPr,
        theme,
        base
      );
      const isSlideNumber = attr(child, 'type') === 'slidenum';
      resolved.text =
        isSlideNumber && slideNumber !== undefined ? String(slideNumber) : runText(child);
      runs.push(resolved);
      continue;
    }
    if (child.localName !== 'r') continue;
    const resolved = runProperties(
      directChildren(child, NS.drawing, 'rPr')[0] ?? defRPr,
      theme,
      base
    );
    resolved.text = runText(child);
    runs.push(resolved);
  }
  if (!runs.length) {
    const endPr = directChildren(paragraph, NS.drawing, 'endParaRPr')[0];
    runs.push(runProperties(endPr ?? defRPr, theme, base));
  }
  // marL normally arrives from the master's lvl1pPr…lvl9pPr ladder. A deck
  // authored without txStyles (the kernel's own minimal master, for one) has
  // none, so fall back to PowerPoint's built-in 0.375" step per outline level
  // or an indent change would write lvl with no visible effect.
  const marL = attrFrom('marL');
  const result: DisplayParagraph = {
    runs,
    align: ALIGNMENTS[attrFrom('algn') ?? ''] ?? 'left',
    level,
    marginLeftPx: marL !== undefined ? px(Number(marL)) : px(level * DEFAULT_LEVEL_MARL_EMU)
  };
  // Bullet: the closest explicit choice wins; buNone stops inheritance.
  let bullet: DisplayBullet | undefined;
  let bulletColor: string | undefined;
  for (const node of sources) {
    const clr = directChildren(node, NS.drawing, 'buClr')[0];
    if (clr && !bulletColor) bulletColor = css(childColor(clr, theme));
    const char = directChildren(node, NS.drawing, 'buChar')[0];
    const auto = directChildren(node, NS.drawing, 'buAutoNum')[0];
    const bulletFont = directChildren(node, NS.drawing, 'buFont')[0];
    if (directChildren(node, NS.drawing, 'buNone').length) {
      bullet = undefined;
      break;
    }
    if (char) {
      bullet = {
        kind: 'char',
        char: mapSymbolBullet(
          attr(char, 'char') ?? '•',
          bulletFont ? attr(bulletFont, 'typeface') : undefined
        )
      };
      break;
    }
    if (auto) {
      bullet = { kind: 'number', numberType: attr(auto, 'type') ?? 'arabicPeriod' };
      break;
    }
  }
  if (bullet) result.bullet = bulletColor ? { ...bullet, color: bulletColor } : bullet;
  for (const node of sources) {
    const lnSpc = directChildren(node, NS.drawing, 'lnSpc')[0];
    if (!lnSpc) continue;
    const percent = directChildren(lnSpc, NS.drawing, 'spcPct')[0];
    const points = directChildren(lnSpc, NS.drawing, 'spcPts')[0];
    if (percent) result.lineSpacing = spacingRatio(Number(attr(percent, 'val') ?? '100000'));
    else if (points)
      result.lineSpacing = spacingRatio(
        px(Number(attr(points, 'val') ?? '0') * 127) / Math.max(8, paragraphSize(result))
      );
    if (result.lineSpacing !== undefined) break;
  }
  const spacing = (name: string): number | undefined => {
    for (const node of sources) {
      const holder = directChildren(node, NS.drawing, name)[0];
      const pts = holder && directChildren(holder, NS.drawing, 'spcPts')[0];
      if (pts) return px(Number(attr(pts, 'val') ?? '0') * 127);
    }
    return undefined;
  };
  result.spaceBeforePx = spacing('spcBef');
  result.spaceAfterPx = spacing('spcAft');
  return result;
}

// ---------------------------------------------------------------------------
// Geometry

interface ShapeTransform {
  off?: XmlElement | undefined;
  ext?: XmlElement | undefined;
  chOff?: XmlElement | undefined;
  chExt?: XmlElement | undefined;
  rot: number;
  flipH: boolean;
  flipV: boolean;
}

function xfrmOf(shape: XmlElement): ShapeTransform | undefined {
  const xfrm =
    elementsByNs(shape, NS.drawing, 'xfrm')[0] ?? elementsByNs(shape, NS.presentation, 'xfrm')[0];
  if (!xfrm) return undefined;
  return {
    off: directChildren(xfrm, NS.drawing, 'off')[0],
    ext: directChildren(xfrm, NS.drawing, 'ext')[0],
    chOff: directChildren(xfrm, NS.drawing, 'chOff')[0],
    chExt: directChildren(xfrm, NS.drawing, 'chExt')[0],
    rot: Number(attr(xfrm, 'rot') ?? '0') / 60000,
    flipH: ['1', 'true'].includes(attr(xfrm, 'flipH') ?? ''),
    flipV: ['1', 'true'].includes(attr(xfrm, 'flipV') ?? '')
  };
}

function geometryPath(
  preset: string,
  width: number,
  height: number,
  adjustments: number[]
): string | undefined {
  const w = width,
    h = height;
  const adj = (index: number, fallback: number) =>
    adjustments[index] !== undefined ? adjustments[index] / 100000 : fallback;
  const box = (points: Array<[number, number]>) =>
    points.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`).join('') +
    'Z';
  switch (preset) {
    case 'roundRect': {
      const radius = Math.min(w, h) * adj(0, 0.16667);
      return `M${radius},0H${w - radius}A${radius},${radius} 0 0 1 ${w},${radius}V${h - radius}A${radius},${radius} 0 0 1 ${w - radius},${h}H${radius}A${radius},${radius} 0 0 1 0,${h - radius}V${radius}A${radius},${radius} 0 0 1 ${radius},0Z`;
    }
    case 'ellipse':
    case 'flowChartConnector':
    case 'flowChartTerminator': {
      const rx = w / 2,
        ry = h / 2;
      return `M0,${ry}A${rx},${ry} 0 0 1 ${w},${ry}A${rx},${ry} 0 0 1 0,${ry}Z`;
    }
    case 'triangle':
      return box([
        [w / 2, 0],
        [w, h],
        [0, h]
      ]);
    case 'rtTriangle':
      return box([
        [0, 0],
        [0, h],
        [w, h]
      ]);
    case 'diamond':
    case 'flowChartDecision':
      return box([
        [w / 2, 0],
        [w, h / 2],
        [w / 2, h],
        [0, h / 2]
      ]);
    case 'parallelogram': {
      const skew = w * adj(0, 0.25);
      return box([
        [skew, 0],
        [w, 0],
        [w - skew, h],
        [0, h]
      ]);
    }
    case 'trapezoid': {
      const skew = w * adj(0, 0.25);
      return box([
        [skew, 0],
        [w - skew, 0],
        [w, h],
        [0, h]
      ]);
    }
    case 'pentagon':
    case 'homePlate': {
      const tip = w * adj(0, 0.25);
      return box([
        [0, 0],
        [w - tip, 0],
        [w, h / 2],
        [w - tip, h],
        [0, h]
      ]);
    }
    case 'hexagon': {
      const tip = w * adj(0, 0.25);
      return box([
        [tip, 0],
        [w - tip, 0],
        [w, h / 2],
        [w - tip, h],
        [tip, h],
        [0, h / 2]
      ]);
    }
    case 'octagon': {
      const side = Math.min(w, h) * adj(0, 0.25);
      return box([
        [side, 0],
        [w - side, 0],
        [w, side],
        [w, h - side],
        [w - side, h],
        [side, h],
        [0, h - side],
        [0, side]
      ]);
    }
    case 'chevron': {
      const notch = w * adj(0, 0.5);
      return box([
        [0, 0],
        [w - notch, 0],
        [w, h / 2],
        [w - notch, h],
        [0, h],
        [notch, h / 2]
      ]);
    }
    case 'plus':
    case 'mathPlus': {
      const arm = Math.min(w, h) * adj(0, 0.25);
      const cx = w / 2,
        cy = h / 2;
      return box([
        [cx - arm, 0],
        [cx + arm, 0],
        [cx + arm, cy - arm],
        [w, cy - arm],
        [w, cy + arm],
        [cx + arm, cy + arm],
        [cx + arm, h],
        [cx - arm, h],
        [cx - arm, cy + arm],
        [0, cy + arm],
        [0, cy - arm],
        [cx - arm, cy - arm]
      ]);
    }
    case 'rightArrow': {
      const head = h * adj(0, 0.5),
        tail = h * adj(1, 0.5);
      return box([
        [0, (h - tail) / 2],
        [w - head, (h - tail) / 2],
        [w - head, 0],
        [w, h / 2],
        [w - head, h],
        [w - head, (h + tail) / 2],
        [0, (h + tail) / 2]
      ]);
    }
    case 'leftArrow': {
      const head = h * adj(0, 0.5),
        tail = h * adj(1, 0.5);
      return box([
        [w, (h - tail) / 2],
        [head, (h - tail) / 2],
        [head, 0],
        [0, h / 2],
        [head, h],
        [head, (h + tail) / 2],
        [w, (h + tail) / 2]
      ]);
    }
    case 'upArrow': {
      const head = w * adj(0, 0.5),
        tail = w * adj(1, 0.5);
      return box([
        [w / 2, 0],
        [w, head],
        [(w + tail) / 2, head],
        [(w + tail) / 2, h],
        [(w - tail) / 2, h],
        [(w - tail) / 2, head],
        [0, head]
      ]);
    }
    case 'downArrow': {
      const head = w * adj(0, 0.5),
        tail = w * adj(1, 0.5);
      return box([
        [w / 2, h],
        [w, h - head],
        [(w + tail) / 2, h - head],
        [(w + tail) / 2, 0],
        [(w - tail) / 2, 0],
        [(w - tail) / 2, h - head],
        [0, h - head]
      ]);
    }
    case 'can': {
      const ry = h * adj(0, 0.25);
      return `M0,${ry}A${w / 2},${ry} 0 0 1 ${w},${ry}L${w},${h - ry}A${w / 2},${ry} 0 0 1 0,${h - ry}Z`;
    }
    case 'star4':
    case 'star5':
    case 'star6':
    case 'star8':
    case 'star10':
    case 'star12':
    case 'star16':
    case 'star24':
    case 'star32': {
      const points = Number(preset.replace('star', '')) || 5;
      const inner = adj(0, 0.382);
      const coords: Array<[number, number]> = [];
      for (let i = 0; i < points * 2; i += 1) {
        const radius = ((i % 2 === 0 ? 1 : inner) * Math.min(w, h)) / 2;
        const angle = (Math.PI * i) / points - Math.PI / 2;
        coords.push([w / 2 + radius * Math.cos(angle), h / 2 + radius * Math.sin(angle)]);
      }
      return box(coords);
    }
    case 'heart':
      return `M${w / 2},${h * 0.32}C${w * 0.15},${h * -0.12} ${w * -0.2},${h * 0.45} ${w / 2},${h}C${w * 1.2},${h * 0.45} ${w * 0.85},${h * -0.12} ${w / 2},${h * 0.32}Z`;
    case 'cloud':
    case 'cloudCallout':
      return `M${w * 0.22},${h * 0.62}A${w * 0.16},${h * 0.22} 0 1 1 ${w * 0.28},${h * 0.38}A${w * 0.2},${h * 0.24} 0 1 1 ${w * 0.58},${h * 0.32}A${w * 0.18},${h * 0.22} 0 1 1 ${w * 0.82},${h * 0.48}A${w * 0.16},${h * 0.2} 0 1 1 ${w * 0.78},${h * 0.7}A${w * 0.22},${h * 0.18} 0 1 1 ${w * 0.22},${h * 0.62}Z`;
    case 'foldedCorner':
      return box([
        [0, 0],
        [w * 0.72, 0],
        [w, h * 0.28],
        [w, h],
        [0, h]
      ]);
    case 'ribbon':
    case 'ribbon2':
    case 'downRibbon':
    case 'upRibbon':
      return box([
        [w * 0.12, h * 0.22],
        [w * 0.88, h * 0.22],
        [w, h * 0.5],
        [w * 0.88, h * 0.78],
        [w * 0.12, h * 0.78],
        [0, h * 0.5]
      ]);
    case 'wedgeRoundRectCallout':
    case 'wedgeRectCallout':
    case 'wedgeEllipseCallout':
      return `M${w * 0.08},${h * 0.08}H${w * 0.92}V${h * 0.62}H${w * 0.38}L${w * 0.18},${h * 0.92}L${w * 0.28},${h * 0.62}H${w * 0.08}Z`;
    case 'round1Rect':
    case 'round2SameRect':
    case 'round2DiagRect':
    case 'snip1Rect':
    case 'snip2SameRect':
    case 'snip2DiagRect':
    case 'snipRoundRect':
    case 'plaque': {
      const radius = Math.min(w, h) * adj(0, 0.16);
      return `M${radius},0H${w - radius}A${radius},${radius} 0 0 1 ${w},${radius}V${h - radius}A${radius},${radius} 0 0 1 ${w - radius},${h}H${radius}A${radius},${radius} 0 0 1 0,${h - radius}V${radius}A${radius},${radius} 0 0 1 ${radius},0Z`;
    }
    case 'teardrop':
      return `M${w * 0.5},0C${w * 0.85},0 ${w},${h * 0.35} ${w},${h * 0.55}A${w * 0.5},${h * 0.45} 0 1 1 ${w * 0.5},0Z`;
    case 'bevel':
    case 'frame':
    case 'halfFrame':
    case 'cube':
    case 'corner':
      return box([
        [0, h * 0.18],
        [w * 0.18, 0],
        [w, 0],
        [w, h * 0.82],
        [w * 0.82, h],
        [0, h]
      ]);
    case 'donut':
    case 'noSmoking':
    case 'blockArc':
    case 'pie':
    case 'chord': {
      const hole = Math.min(w, h) * adj(0, 0.25);
      return `M0,${h / 2}A${w / 2},${h / 2} 0 1 1 ${w},${h / 2}A${w / 2},${h / 2} 0 1 1 0,${h / 2}M${hole},${h / 2}A${w / 2 - hole},${h / 2 - hole} 0 1 0 ${w - hole},${h / 2}A${w / 2 - hole},${h / 2 - hole} 0 1 0 ${hole},${h / 2}Z`;
    }
    case 'leftBrace':
    case 'rightBrace':
    case 'bracePair':
    case 'leftBracket':
    case 'rightBracket':
    case 'bracketPair':
      return `M${w * 0.35},0H${w * 0.65}V${h * 0.08}H${w * 0.55}V${h * 0.92}H${w * 0.65}V${h}H${w * 0.35}V${h * 0.92}H${w * 0.45}V${h * 0.08}H${w * 0.35}Z`;
    case 'flowChartProcess':
    case 'flowChartPredefinedProcess':
    case 'flowChartAlternateProcess':
    case 'actionButtonBlank':
    case 'actionButtonHome':
    case 'actionButtonHelp':
    case 'actionButtonInformation':
    case 'actionButtonForwardNext':
    case 'actionButtonBackPrevious':
    case 'actionButtonEnd':
    case 'actionButtonBeginning':
    case 'actionButtonReturn':
    case 'actionButtonDocument':
    case 'actionButtonSound':
    case 'actionButtonMovie':
      return box([
        [0, 0],
        [w, 0],
        [w, h],
        [0, h]
      ]);
    case 'flowChartDocument':
      return `M0,0H${w}V${h * 0.82}C${w * 0.75},${h * 1.05} ${w * 0.25},${h * 0.6} 0,${h}Z`;
    case 'lightningBolt':
      return box([
        [w * 0.4, 0],
        [w * 0.7, 0],
        [w * 0.45, h * 0.42],
        [w, h * 0.42],
        [w * 0.28, h],
        [w * 0.38, h * 0.58],
        [0, h * 0.58]
      ]);
    case 'moon':
      return `M${w * 0.7},0A${w * 0.55},${h * 0.5} 0 1 0 ${w * 0.7},${h}A${w * 0.38},${h * 0.5} 0 1 1 ${w * 0.7},0Z`;
    case 'sun':
    case 'smileyFace': {
      const rx = w / 2,
        ry = h / 2;
      return `M0,${ry}A${rx},${ry} 0 0 1 ${w},${ry}A${rx},${ry} 0 0 1 0,${ry}Z`;
    }
    case 'mathMinus':
      return box([
        [0, h * 0.38],
        [w, h * 0.38],
        [w, h * 0.62],
        [0, h * 0.62]
      ]);
    case 'mathMultiply':
      return box([
        [w * 0.15, 0],
        [w * 0.5, h * 0.35],
        [w * 0.85, 0],
        [w, h * 0.15],
        [w * 0.65, h * 0.5],
        [w, h * 0.85],
        [w * 0.85, h],
        [w * 0.5, h * 0.65],
        [w * 0.15, h],
        [0, h * 0.85],
        [w * 0.35, h * 0.5],
        [0, h * 0.15]
      ]);
    case 'mathDivide':
    case 'mathEqual':
      return (
        box([
          [0, h * 0.2],
          [w, h * 0.2],
          [w, h * 0.38],
          [0, h * 0.38]
        ]) +
        box([
          [0, h * 0.62],
          [w, h * 0.62],
          [w, h * 0.8],
          [0, h * 0.8]
        ])
      );
    case 'decagon':
    case 'dodecagon': {
      const sides = preset === 'dodecagon' ? 12 : 10;
      const coords: Array<[number, number]> = [];
      for (let i = 0; i < sides; i += 1) {
        const angle = (Math.PI * 2 * i) / sides - Math.PI / 2;
        coords.push([w / 2 + (w / 2) * Math.cos(angle), h / 2 + (h / 2) * Math.sin(angle)]);
      }
      return box(coords);
    }
    case 'explosion1':
    case 'explosion2':
    case 'irregularSeal1':
    case 'irregularSeal2': {
      const coords: Array<[number, number]> = [];
      for (let i = 0; i < 16; i += 1) {
        const radius = ((i % 2 === 0 ? 1 : 0.45) * Math.min(w, h)) / 2;
        const angle = (Math.PI * i) / 8 - Math.PI / 2;
        coords.push([w / 2 + radius * Math.cos(angle), h / 2 + radius * Math.sin(angle)]);
      }
      return box(coords);
    }
    case 'wave':
    case 'doubleWave':
      return `M0,${h * 0.4}C${w * 0.25},${h * 0.1} ${w * 0.25},${h * 0.7} ${w * 0.5},${h * 0.4}C${w * 0.75},${h * 0.1} ${w * 0.75},${h * 0.7} ${w},${h * 0.4}V${h * 0.75}C${w * 0.75},${h} ${w * 0.75},${h * 0.5} ${w * 0.5},${h * 0.75}C${w * 0.25},${h} ${w * 0.25},${h * 0.5} 0,${h * 0.75}Z`;
    case 'straightConnector1':
    case 'line':
      return `M0,0L${w},${h}`;
    case 'bentConnector2':
      return `M0,0H${w}V${h}`;
    case 'bentConnector3':
      return `M0,0H${w * adj(0, 0.5)}V${h}H${w}`;
    case 'bentConnector4':
    case 'bentConnector5':
    case 'curvedConnector2':
    case 'curvedConnector3':
    case 'curvedConnector4':
    case 'curvedConnector5':
      return `M0,${h / 2}L${w},${h / 2}`;
    default:
      return undefined;
  }
}

function customGeometryPath(
  spPr: XmlElement | undefined,
  width: number,
  height: number,
  _visuals: Set<string>
): string | undefined {
  const cust = spPr && elementsByNs(spPr, NS.drawing, 'custGeom')[0];
  if (!cust) return undefined;
  const paths = elementsByNs(cust, NS.drawing, 'path');
  if (!paths.length) return undefined;
  const pieces: string[] = [];
  for (const path of paths) {
    const pw = Number(attr(path, 'w') ?? '21600') || 21600;
    const ph = Number(attr(path, 'h') ?? '21600') || 21600;
    const sx = width / pw,
      sy = height / ph;
    let cursor: [number, number] = [0, 0];
    const point = (node: XmlElement): [number, number] | undefined => {
      const pt =
        directChildren(node, NS.drawing, 'pt')[0] ?? (node.localName === 'pt' ? node : undefined);
      if (!pt) return undefined;
      return [Number(attr(pt, 'x') ?? '0') * sx, Number(attr(pt, 'y') ?? '0') * sy];
    };
    for (const child of path.children) {
      if (child.kind !== 'element') continue;
      if (child.localName === 'moveTo') {
        const next = point(child);
        if (next) {
          cursor = next;
          pieces.push(`M${next[0].toFixed(2)},${next[1].toFixed(2)}`);
        }
      } else if (child.localName === 'lnTo') {
        const next = point(child);
        if (next) {
          cursor = next;
          pieces.push(`L${next[0].toFixed(2)},${next[1].toFixed(2)}`);
        }
      } else if (child.localName === 'cubicBezTo') {
        const pts = directChildren(child, NS.drawing, 'pt');
        if (pts.length >= 3) {
          const a = point(pts[0]!),
            b = point(pts[1]!),
            c = point(pts[2]!);
          if (a && b && c) {
            cursor = c;
            pieces.push(
              `C${a[0].toFixed(2)},${a[1].toFixed(2)} ${b[0].toFixed(2)},${b[1].toFixed(2)} ${c[0].toFixed(2)},${c[1].toFixed(2)}`
            );
          }
        }
      } else if (child.localName === 'quadBezTo') {
        const pts = directChildren(child, NS.drawing, 'pt');
        if (pts.length >= 2) {
          const a = point(pts[0]!),
            b = point(pts[1]!);
          if (a && b) {
            cursor = b;
            pieces.push(
              `Q${a[0].toFixed(2)},${a[1].toFixed(2)} ${b[0].toFixed(2)},${b[1].toFixed(2)}`
            );
          }
        }
      } else if (child.localName === 'close') {
        pieces.push('Z');
      } else if (child.localName === 'arcTo') {
        const wr = Number(attr(child, 'wR') ?? '0') * sx;
        const hr = Number(attr(child, 'hR') ?? '0') * sy;
        const start = (Number(attr(child, 'stAng') ?? '0') / 60000) * (Math.PI / 180);
        const sweep = (Number(attr(child, 'swAng') ?? '0') / 60000) * (Math.PI / 180);
        const centerX = cursor[0] - wr * Math.cos(start);
        const centerY = cursor[1] - hr * Math.sin(start);
        const end: [number, number] = [
          centerX + wr * Math.cos(start + sweep),
          centerY + hr * Math.sin(start + sweep)
        ];
        pieces.push(
          `A${Math.abs(wr).toFixed(2)},${Math.abs(hr).toFixed(2)} 0 ${Math.abs(sweep) > Math.PI ? 1 : 0} ${sweep > 0 ? 1 : 0} ${end[0].toFixed(2)},${end[1].toFixed(2)}`
        );
        cursor = end;
      }
    }
  }
  return pieces.length ? pieces.join('') : undefined;
}

function shapeEffects(
  spPr: XmlElement | undefined,
  theme: ThemeContext,
  visuals: Set<string>
): Pick<DisplayItem, 'shadow' | 'glow' | 'softEdge'> {
  const effects = spPr && elementsByNs(spPr, NS.drawing, 'effectLst')[0];
  if (!effects) return {};
  const out: Pick<DisplayItem, 'shadow' | 'glow' | 'softEdge'> = {};
  for (const child of effects.children) {
    if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
    if (child.localName === 'outerShdw') {
      const dist = px(Number(attr(child, 'dist') ?? '0'));
      const dir = (Number(attr(child, 'dir') ?? '0') / 60000) * (Math.PI / 180);
      out.shadow = {
        dx: dist * Math.cos(dir),
        dy: dist * Math.sin(dir),
        blur: Math.max(0.5, px(Number(attr(child, 'blurRad') ?? '38100'))),
        color: css(childColor(child, theme)) ?? 'rgba(0,0,0,0.35)'
      };
      continue;
    }
    if (child.localName === 'glow') {
      out.glow = {
        blur: Math.max(0.5, px(Number(attr(child, 'rad') ?? '50800'))),
        color: css(childColor(child, theme)) ?? 'rgba(79,129,189,0.6)'
      };
      continue;
    }
    if (child.localName === 'softEdge') {
      out.softEdge = Math.max(0.4, px(Number(attr(child, 'rad') ?? '25400')));
      continue;
    }
    visuals.add(`effect.${child.localName}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Theme, master and layout context for one slide

function parseTheme(
  themeNode: XmlElement | undefined
): Pick<ThemeContext, 'scheme' | 'majorLatin' | 'majorEa' | 'minorLatin' | 'minorEa'> {
  const schemeNode = themeNode && elementsByNs(themeNode, NS.drawing, 'clrScheme')[0];
  const scheme: Record<string, string> = {};
  if (schemeNode) {
    for (const slot of schemeNode.children) {
      if (slot.kind !== 'element') continue;
      const srgb = directChildren(slot, NS.drawing, 'srgbClr')[0];
      const sys = directChildren(slot, NS.drawing, 'sysClr')[0];
      const value =
        (srgb && attr(srgb, 'val')) ||
        (sys &&
          (attr(sys, 'lastClr') ??
            (attr(sys, 'val') === 'windowText'
              ? '000000'
              : attr(sys, 'val') === 'window'
                ? 'FFFFFF'
                : undefined)));
      if (value && /^[0-9a-fA-F]{6}$/.test(value)) scheme[slot.localName] = value.toUpperCase();
    }
  }
  scheme.dk1 ??= '000000';
  scheme.lt1 ??= 'FFFFFF';
  const fontNode = themeNode && elementsByNs(themeNode, NS.drawing, 'fontScheme')[0];
  const fontOf = (kind: string, script: string) => {
    const group = fontNode && directChildren(fontNode, NS.drawing, kind)[0];
    const node = group && directChildren(group, NS.drawing, script)[0];
    return (node && attr(node, 'typeface')) || '';
  };
  const scriptFont = (scheme: XmlElement | undefined, kind: string, script: string) => {
    const group = scheme && directChildren(scheme, NS.drawing, kind)[0];
    if (!group) return '';
    for (const child of group.children) {
      if (
        child.kind === 'element' &&
        child.localName === 'font' &&
        attr(child, 'script') === script
      ) {
        return attr(child, 'typeface') || '';
      }
    }
    return '';
  };
  return {
    scheme,
    majorLatin: fontOf('majorFont', 'latin') || 'Calibri',
    majorEa: fontOf('majorFont', 'ea') || scriptFont(fontNode, 'majorFont', 'Hans') || '微软雅黑',
    minorLatin: fontOf('minorFont', 'latin') || 'Calibri',
    minorEa: fontOf('minorFont', 'ea') || scriptFont(fontNode, 'minorFont', 'Hans') || '微软雅黑'
  };
}

interface SlideContext {
  fonts?: EmbeddedFontMetrics[];
  slide: XmlElement;
  slidePart: string;
  layout?: XmlElement | undefined;
  layoutPart?: string | undefined;
  master?: XmlElement | undefined;
  masterPart?: string | undefined;
  theme: ThemeContext;
  tableStyles?: XmlElement | undefined;
  /** One-based position of this slide in the deck; resolves slidenum fields. */
  slideNumber?: number | undefined;
}

function themeForSlide(
  parts: PartMap,
  context: { layoutPart?: string | undefined; masterPart?: string | undefined }
): ThemeContext {
  const themeRel =
    context.masterPart &&
    relsFor(parts, context.masterPart).find((item) => item.type === relType('theme'));
  const themePart = themeRel ? resolveTarget(context.masterPart!, themeRel.target) : '';
  const themeNode = themePart && parts.get(themePart) ? parseXml(parts.get(themePart)!) : undefined;
  const masterNode =
    context.masterPart && parts.get(context.masterPart)
      ? parseXml(parts.get(context.masterPart)!)
      : undefined;
  const clrMapNode = masterNode && elementsByNs(masterNode, NS.presentation, 'clrMap')[0];
  const clrMap: Record<string, string> = {};
  if (clrMapNode) {
    for (const item of clrMapNode.attrs) {
      if (!item.rawName.includes(':')) clrMap[item.localName] = item.value;
    }
  }
  return { clrMap, ...parseTheme(themeNode) };
}

// Theme slot hex values for model inspection. Documents authored by the native
// templates use schemeClr references, so explicit-style reads resolve them
// against the package's theme (single-master native packages carry one theme).
export function themeSchemeForParts(
  parts: Map<string, Uint8Array>
): Record<string, string> | undefined {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/theme\/[^/]+\.xml$/.test(name)) continue;
    return parseTheme(parseXml(bytes)).scheme;
  }
  return undefined;
}

function contextForSlide(model: DocumentModel, slideId: string, parts: PartMap): SlideContext {
  const slideMeta = model.slides.find((item) => item.slideId === slideId);
  if (!slideMeta) throw new Error(`Slide ${slideId} was not found.`);
  const slidePart = slideMeta.partName;
  const slide = parseXml(parts.get(slidePart)!);
  const layoutRel = relsFor(parts, slidePart).find(
    (item) => item.type === relType('slideLayout') && !item.external
  );
  const layoutPart = layoutRel ? resolveTarget(slidePart, layoutRel.target) : '';
  const layout = layoutPart && parts.get(layoutPart) ? parseXml(parts.get(layoutPart)!) : undefined;
  const masterRel =
    layoutPart &&
    relsFor(parts, layoutPart).find(
      (item) => item.type === relType('slideMaster') && !item.external
    );
  const masterPart = masterRel ? resolveTarget(layoutPart!, masterRel.target) : '';
  const master = masterPart && parts.get(masterPart) ? parseXml(parts.get(masterPart)!) : undefined;
  const context: SlideContext = {
    slide,
    slidePart,
    layout,
    layoutPart,
    master,
    masterPart,
    slideNumber: model.slides.findIndex((item) => item.slideId === slideId) + 1,
    theme: { scheme: {}, clrMap: {}, majorLatin: '', majorEa: '', minorLatin: '', minorEa: '' }
  };
  const styleRel = relsFor(parts, 'ppt/presentation.xml').find(
    (item) => item.type === relType('tableStyles') && !item.external
  );
  const stylePart = styleRel && parts.get(resolveTarget('ppt/presentation.xml', styleRel.target));
  if (stylePart) context.tableStyles = parseXml(stylePart);
  context.theme = themeForSlide(parts, context);
  return context;
}

// ---------------------------------------------------------------------------
// Image embedding. Browser-safe rasters and SVG embed; WMF/EMF stay as
// named placeholders. External relations are never followed.

function asciiHead(data: Uint8Array, max = 256): string {
  const limit = Math.min(data.length, max);
  let out = '';
  for (let index = 0; index < limit; index += 1) {
    const byte = data[index]!;
    if (byte === 0) break;
    if (byte < 128) out += String.fromCharCode(byte);
  }
  return out.replace(/^\uFEFF/, '').trimStart();
}

function sniffMedia(data: Uint8Array): { mime?: string; unsupported?: string } {
  if (data.length >= 8 && data[0] === 137 && data[1] === 80 && data[2] === 78 && data[3] === 71)
    return { mime: 'image/png' };
  if (data.length >= 3 && data[0] === 255 && data[1] === 216) return { mime: 'image/jpeg' };
  if (data.length >= 6 && data[0] === 71 && data[1] === 73 && data[2] === 70 && data[3] === 56)
    return { mime: 'image/gif' };
  if (data.length >= 2 && data[0] === 66 && data[1] === 77) return { mime: 'image/bmp' };
  if (
    data.length >= 12 &&
    data[0] === 82 &&
    data[1] === 73 &&
    data[2] === 70 &&
    data[3] === 70 &&
    data[8] === 87 &&
    data[9] === 69 &&
    data[10] === 66 &&
    data[11] === 80
  ) {
    return { mime: 'image/webp' };
  }
  const head = asciiHead(data);
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg')))
    return { mime: 'image/svg+xml' };
  if (
    data.length >= 4 &&
    data[0] === 0xd7 &&
    data[1] === 0xcd &&
    data[2] === 0xc6 &&
    data[3] === 0x9a
  )
    return { unsupported: 'image.wmf' };
  if (
    data.length >= 44 &&
    data[0] === 1 &&
    data[1] === 0 &&
    data[2] === 0 &&
    data[3] === 0 &&
    asciiHead(data.subarray(40, 44)) === ' EMF'
  ) {
    return { unsupported: 'image.emf' };
  }
  return { unsupported: 'image.unsupportedMedia' };
}

function embedDataUrl(media: string, data: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i]!,
      b = data[i + 1] ?? 0,
      c = data[i + 2] ?? 0;
    chunks.push(
      alphabet[a >> 2]! +
        alphabet[((a & 3) << 4) | (b >> 4)]! +
        (i + 1 < data.length ? alphabet[((b & 15) << 2) | (c >> 6)] : '=') +
        (i + 2 < data.length ? alphabet[c & 63] : '=')
    );
  }
  return `data:${media};base64,${chunks.join('')}`;
}

function resolvePicture(
  parts: PartMap,
  sourcePart: string,
  host: XmlElement,
  visuals?: Set<string>
): { imageUrl?: string; vectorSvg?: DisplayItem['vectorSvg'] } {
  const blip = elementsByNs(host, NS.drawing, 'blip')[0];
  // Modern Office files may carry only an SVG extension, without a raster
  // fallback on a:blip. Resolve embedded package relationships only.
  const svgBlip =
    blip &&
    elementsByNs(blip, 'http://schemas.microsoft.com/office/drawing/2016/SVG/main', 'svgBlip')[0];
  const id =
    (blip && attr(blip, 'embed', NS.relationships)) ||
    (svgBlip && attr(svgBlip, 'embed', NS.relationships));
  if (!id) return {};
  const data = relatedById(parts, sourcePart, id);
  if (!data || data.length > 8 * 1024 * 1024) return {};
  const sniffed = sniffMedia(data);
  if (sniffed.mime) return { imageUrl: embedDataUrl(sniffed.mime, data) };
  const vector = renderMetafile(data);
  if (vector) return { vectorSvg: vector };
  if (sniffed.unsupported) visuals?.add(sniffed.unsupported);
  return {};
}

function embeddedImage(
  parts: PartMap,
  sourcePart: string,
  host: XmlElement,
  visuals?: Set<string>
): string | undefined {
  return resolvePicture(parts, sourcePart, host, visuals).imageUrl;
}

// ---------------------------------------------------------------------------
// Table rendering

function parseTable(
  frame: XmlElement,
  context: SlideContext,
  x: number,
  y: number,
  width: number
): DisplayTable | undefined {
  const theme = context.theme;
  const table = elementsByNs(frame, NS.drawing, 'tbl')[0];
  if (!table) return undefined;
  const grid = directChildren(table, NS.drawing, 'tblGrid')[0];
  const rowNodes = directChildren(table, NS.drawing, 'tr');
  const columns = (grid ? directChildren(grid, NS.drawing, 'gridCol') : []).map((node) =>
    px(Number(attr(node, 'w') ?? '0'))
  );
  if (!columns.length || !rowNodes.length) return undefined;
  const scale = width / (columns.reduce((sum, item) => sum + item, 0) || width);
  const scaledColumns = columns.map((item) => item * scale);
  const properties = directChildren(table, NS.drawing, 'tblPr')[0];
  const styleId =
    properties &&
    directChildren(properties, NS.drawing, 'tableStyleId')[0]
      ?.children.filter((child) => child.kind === 'text')
      .map((child) => child.text)
      .join('');
  const style =
    context.tableStyles &&
    elementsByNs(context.tableStyles, NS.drawing, 'tblStyle').find(
      (entry) => attr(entry, 'styleId') === styleId
    );
  const flag = (name: string) => properties && ['1', 'true'].includes(attr(properties, name) ?? '');
  const hasHeader = flag('firstRow');
  const hasLastRow = flag('lastRow');
  const hasFirstColumn = flag('firstCol');
  const hasLastColumn = flag('lastCol');
  const hasRowBands = flag('bandRow');
  const hasColumnBands = flag('bandCol');
  const lastColumnIndex = scaledColumns.length - 1;
  const rows: DisplayTable['rows'] = [];
  let offsetY = y;
  // Precompute each row's height so a vertically merged cell (rowSpan) can sum
  // the rows it spans into one tall cell, matching PowerPoint.
  const rowHeights = rowNodes.map((node) => Math.max(1, px(Number(attr(node, 'h') ?? '0'))));
  for (const [rowIndex, rowNode] of rowNodes.entries()) {
    const rowHeight = rowHeights[rowIndex]!;
    const cells: DisplayTableCell[] = [];
    let offsetX = x;
    const cellNodes = directChildren(rowNode, NS.drawing, 'tc');
    for (let index = 0; index < cellNodes.length; index += 1) {
      const cell = cellNodes[index]!;
      const span = Math.max(1, Number(attr(cell, 'gridSpan') ?? '1'));
      const rowSpan = Math.max(1, Number(attr(cell, 'rowSpan') ?? '1'));
      const merged =
        ['1', 'true'].includes(attr(cell, 'hMerge') ?? '') ||
        ['1', 'true'].includes(attr(cell, 'vMerge') ?? '');
      const cellWidth = scaledColumns
        .slice(index, index + span)
        .reduce((sum, item) => sum + item, 0);
      // Resolve the table style per cell in DrawingML's precedence order: whole
      // table, then row and column bands, then first/last row and column
      // emphasis, each overriding the previous. A cell's own tcPr fill and
      // text colour then win over every style region.
      const gridColumnEnd = index + span - 1;
      const regions = style
        ? [
            'wholeTbl',
            hasRowBands ? ((rowIndex + (hasHeader ? 1 : 0)) % 2 === 0 ? 'band1H' : 'band2H') : '',
            hasColumnBands
              ? (index + (hasFirstColumn ? 1 : 0)) % 2 === 0
                ? 'band1V'
                : 'band2V'
              : '',
            hasHeader && rowIndex === 0 ? 'firstRow' : '',
            hasLastRow && rowIndex === rowNodes.length - 1 ? 'lastRow' : '',
            hasFirstColumn && index === 0 ? 'firstCol' : '',
            hasLastColumn && gridColumnEnd === lastColumnIndex ? 'lastCol' : ''
          ]
            .filter(Boolean)
            .flatMap((name) => directChildren(style, NS.drawing, name))
        : [];
      let regionFill: string | undefined;
      let textStyle: XmlElement | undefined;
      for (const region of regions) {
        const styleFill = elementsByNs(region, NS.drawing, 'fill')[0];
        regionFill = css(childColor(styleFill, theme)) ?? regionFill;
        textStyle = directChildren(region, NS.drawing, 'tcTxStyle')[0] ?? textStyle;
      }
      if (!merged) {
        const cellProperties = directChildren(cell, NS.drawing, 'tcPr')[0];
        const fillNode =
          cellProperties && directChildren(cellProperties, NS.drawing, 'solidFill')[0];
        // Each tcPr lnL/lnR/lnT/lnB draws only its own edge: its colour, width
        // and dash, or a 'none' colour when it carries noFill. A cell with no
        // ln* at all leaves `edges` undefined so the renderer keeps the default
        // grid. Width defaults to 1px when the edge declares no @w.
        const edgeOf = (name: string): DisplayEdge | undefined => {
          const ln = cellProperties && directChildren(cellProperties, NS.drawing, name)[0];
          if (!ln) return undefined;
          const color = directChildren(ln, NS.drawing, 'noFill').length
            ? 'none'
            : (css(childColor(ln, theme)) ?? 'none');
          const width = Math.max(0.5, px(Number(attr(ln, 'w') ?? '9525')));
          const dashNode = directChildren(ln, NS.drawing, 'prstDash')[0];
          const dash = dashNode ? DASH_PATTERNS[attr(dashNode, 'val') ?? ''] : undefined;
          return { color, width, ...(dash ? { dash } : {}) };
        };
        const top = edgeOf('lnT');
        const right = edgeOf('lnR');
        const bottom = edgeOf('lnB');
        const left = edgeOf('lnL');
        const edges: NonNullable<DisplayTableCell['edges']> = {
          ...(top !== undefined ? { top } : {}),
          ...(right !== undefined ? { right } : {}),
          ...(bottom !== undefined ? { bottom } : {}),
          ...(left !== undefined ? { left } : {})
        };
        const hasEdges = Object.keys(edges).length > 0;
        const body = directChildren(cell, NS.drawing, 'txBody')[0];
        const color =
          css(childColor(textStyle, theme)) ?? `#${resolveSchemeSlot(theme, 'tx1') ?? '000000'}`;
        const chain: StyleChain = {
          levels: Array.from({ length: 9 }, () => ({ defRPr: textStyle }))
        };
        // tcPr@marL/marR/marT/marB set the cell's own text insets (EMU). Absent
        // leaves the inset undefined so the renderer keeps its default padding.
        const margin = (name: string) => {
          const value = cellProperties && attr(cellProperties, name);
          return value !== undefined && value !== '' ? px(Number(value)) : undefined;
        };
        // A vertically merged cell spans its own row plus the following
        // rowSpan-1 rows; the covered rows' vMerge cells are skipped below.
        const cellHeight = rowHeights
          .slice(rowIndex, rowIndex + rowSpan)
          .reduce((sum, item) => sum + item, 0);
        cells.push({
          x: offsetX,
          y: offsetY,
          width: cellWidth,
          height: cellHeight,
          fill: css(childColor(fillNode, theme)) ?? regionFill,
          ...(hasEdges ? { edges } : {}),
          anchor:
            (cellProperties && (attr(cellProperties, 'anchor') as 't' | 'ctr' | 'b' | undefined)) ??
            undefined,
          ...(margin('marL') !== undefined ? { insetL: margin('marL') } : {}),
          ...(margin('marR') !== undefined ? { insetR: margin('marR') } : {}),
          ...(margin('marT') !== undefined ? { insetT: margin('marT') } : {}),
          ...(margin('marB') !== undefined ? { insetB: margin('marB') } : {}),
          ...(cellProperties &&
          ['vert', 'vert270', 'eaVert'].includes(attr(cellProperties, 'vert') ?? '')
            ? { vert: attr(cellProperties, 'vert') as 'vert' | 'vert270' | 'eaVert' }
            : {}),
          paragraphs: body
            ? directChildren(body, NS.drawing, 'p').map((node) =>
                paragraphOf(
                  node,
                  chain,
                  theme,
                  {
                    sizePt: 14,
                    latin: theme.minorLatin,
                    ea: theme.minorEa,
                    color
                  },
                  undefined,
                  context.slideNumber
                )
              )
            : []
        });
      }
      offsetX += cellWidth;
      index += span - 1;
    }
    rows.push({ height: rowHeight, cells });
    offsetY += rowHeight;
  }
  return { columns: scaledColumns, rows };
}

// ---------------------------------------------------------------------------
// Shape conversion

interface GroupFrame {
  offX: number;
  offY: number;
  chOffX: number;
  chOffY: number;
  scaleX: number;
  scaleY: number;
}

function mapPoint(groups: GroupFrame[], xEmu: number, yEmu: number): [number, number] {
  let x = xEmu,
    y = yEmu;
  for (const group of groups) {
    x = group.offX + (x - group.chOffX) * group.scaleX;
    y = group.offY + (y - group.chOffY) * group.scaleY;
  }
  return [x, y];
}

function mapSize(groups: GroupFrame[], cxEmu: number, cyEmu: number): [number, number] {
  let cx = cxEmu,
    cy = cyEmu;
  for (const group of groups) {
    cx *= group.scaleX;
    cy *= group.scaleY;
  }
  return [cx, cy];
}

const SHAPE_DEFAULT_SIZE: Record<string, number> = {
  title: 40,
  ctrTitle: 44,
  subTitle: 24,
  body: 28
};

// Theme style references (p:style fillRef/lnRef/fontRef) resolve the Office
// default look for shapes without explicit spPr styles.
function styleRefOf(
  shape: XmlElement,
  theme: ThemeContext
): { fill?: DisplayFill; line?: DisplayLine | undefined; fontColor?: string } {
  const style = directChildren(shape, NS.presentation, 'style')[0];
  if (!style) return {};
  const out: {
    fill?: DisplayFill;
    line?: DisplayLine | undefined;
    fontColor?: string;
  } = {};
  const fillRef = directChildren(style, NS.drawing, 'fillRef')[0];
  if (fillRef && Number(attr(fillRef, 'idx') ?? '0') > 0) {
    const color = css(childColor(fillRef, theme));
    if (color) out.fill = { kind: 'solid', color };
  }
  const lnRef = directChildren(style, NS.drawing, 'lnRef')[0];
  if (lnRef && Number(attr(lnRef, 'idx') ?? '0') > 0) {
    const color = css(childColor(lnRef, theme));
    if (color) out.line = { color, width: 1 };
  }
  const fontRef = directChildren(style, NS.drawing, 'fontRef')[0];
  if (fontRef) {
    const color = css(childColor(fontRef, theme));
    if (color) out.fontColor = color;
  }
  return out;
}

function convertShape(
  shape: XmlElement,
  context: SlideContext,
  parts: PartMap,
  sourcePart: string,
  groups: GroupFrame[],
  elementId: string,
  decoration: boolean,
  visuals: Set<string>
): DisplayItem | undefined {
  const theme = context.theme;
  const ph = phOf(shape);
  const chain = buildChain(context.slide, context.layout, context.master, ph);
  const nameNode = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
  const spPr = directChildren(shape, NS.presentation, 'spPr')[0];
  let xfrm = xfrmOf(shape);
  if (ph && (!xfrm?.off || !xfrm?.ext)) {
    const inherited = [findPhShape(context.layout, ph), findPhShape(context.master, ph)]
      .map((node) => node && xfrmOf(node))
      .find((node) => node?.off && node?.ext);
    if (!xfrm) xfrm = inherited;
    else {
      const off = xfrm.off ?? inherited?.off;
      const ext = xfrm.ext ?? inherited?.ext;
      if (!off || !ext) return undefined;
      xfrm = { ...xfrm, off, ext };
    }
  }
  if (!xfrm?.off || !xfrm?.ext) return undefined;
  const [xEmu, yEmu] = mapPoint(
    groups,
    Number(attr(xfrm.off, 'x') ?? '0'),
    Number(attr(xfrm.off, 'y') ?? '0')
  );
  const [cxEmu, cyEmu] = mapSize(
    groups,
    Number(attr(xfrm.ext, 'cx') ?? '0'),
    Number(attr(xfrm.ext, 'cy') ?? '0')
  );
  const lineSpPr = directChildren(shape, NS.presentation, 'spPr')[0];
  const linePresetNode = lineSpPr && elementsByNs(lineSpPr, NS.drawing, 'prstGeom')[0];
  const linePreset = linePresetNode && attr(linePresetNode, 'prst');
  if (
    shape.localName !== 'cxnSp' &&
    !(linePreset && LINE_PRESETS.has(linePreset)) &&
    (cxEmu <= 0 || cyEmu <= 0)
  )
    return undefined;
  const x = px(xEmu),
    y = px(yEmu),
    width = px(cxEmu),
    height = px(cyEmu);
  const styleRef = styleRefOf(shape, theme);
  const fill = parseFill(spPr, theme, parts, sourcePart, visuals) ??
    (ph ? undefined : styleRef.fill) ?? { kind: 'none' as const };
  const line = parseLine(spPr, theme) ?? (ph ? undefined : styleRef.line);
  const effects = shapeEffects(spPr, theme, visuals);
  const customPath = customGeometryPath(spPr, width, height, visuals);
  const presetNode = spPr && elementsByNs(spPr, NS.drawing, 'prstGeom')[0];
  const preset = (presetNode && attr(presetNode, 'prst')) || 'rect';
  const avLst = presetNode && directChildren(presetNode, NS.drawing, 'avLst')[0];
  const adjustments = avLst
    ? directChildren(avLst, NS.drawing, 'gd').map((node) =>
        Number((attr(node, 'fmla') ?? 'val 0').replace(/^val\s*/, ''))
      )
    : [];
  const presetPath = customPath ? undefined : geometryPath(preset, width, height, adjustments);
  if (!customPath && !presetPath && preset !== 'rect') visuals.add(`geometry.prstGeom.${preset}`);
  const item: DisplayItem = {
    elementId,
    kind: 'shape',
    name: (nameNode && attr(nameNode, 'name')) || 'shape',
    decoration: decoration || undefined,
    x,
    y,
    width,
    height,
    rotationDeg: xfrm.rot || undefined,
    flipH: xfrm.flipH || undefined,
    flipV: xfrm.flipV || undefined,
    shapePath: customPath ?? presetPath,
    triangleStart:
      (spPr && elementsByNs(spPr, NS.drawing, 'headEnd').some(isArrowEnd)) || undefined,
    triangleEnd: (spPr && elementsByNs(spPr, NS.drawing, 'tailEnd').some(isArrowEnd)) || undefined,
    arrowStartSize: spPr ? arrowSize(elementsByNs(spPr, NS.drawing, 'headEnd')[0]) : undefined,
    arrowEndSize: spPr ? arrowSize(elementsByNs(spPr, NS.drawing, 'tailEnd')[0]) : undefined,
    fill,
    line,
    ...effects
  };
  const inheritedPrompt =
    decoration && ph !== undefined && (!ph.type || PROMPT_PLACEHOLDER_TYPES.has(ph.type));
  const txBody = inheritedPrompt ? undefined : directChildren(shape, NS.presentation, 'txBody')[0];
  if (txBody) {
    const bodyPr = directChildren(txBody, NS.drawing, 'bodyPr')[0];
    const autofit = bodyPr && elementsByNs(bodyPr, NS.drawing, 'normAutofit')[0];
    const autofitScale = autofit ? Number(attr(autofit!, 'fontScale') ?? '100000') / 100000 : 1;
    const anchor = ((bodyPr && attr(bodyPr, 'anchor')) as 't' | 'ctr' | 'b' | undefined) ?? 't';
    const vert = bodyPr && attr(bodyPr, 'vert');
    item.body = {
      anchor,
      insetL: px(Number((bodyPr && attr(bodyPr, 'lIns')) ?? '91440')),
      insetT: px(Number((bodyPr && attr(bodyPr, 'tIns')) ?? '45720')),
      insetR: px(Number((bodyPr && attr(bodyPr, 'rIns')) ?? '91440')),
      insetB: px(Number((bodyPr && attr(bodyPr, 'bIns')) ?? '45720')),
      autofitScale,
      vert:
        vert && ['vert', 'vert270', 'eaVert'].includes(vert)
          ? (vert as 'vert' | 'vert270' | 'eaVert')
          : undefined
    };
    const textColor = styleRef.fontColor ?? `#${resolveSchemeSlot(theme, 'tx1') ?? '000000'}`;
    const defaults: TextDefaults = {
      sizePt: (SHAPE_DEFAULT_SIZE[ph?.type ?? ''] ?? 18) * autofitScale,
      color: textColor,
      latin: TITLE_PH.has(ph?.type ?? '') ? theme.majorLatin : theme.minorLatin,
      ea: TITLE_PH.has(ph?.type ?? '') ? theme.majorEa : theme.minorEa
    };
    item.paragraphs = directChildren(txBody, NS.drawing, 'p').map((node) => {
      const paragraph = paragraphOf(node, chain, theme, defaults, ph?.type, context.slideNumber);
      let scalarOffset = 0;
      const softBreakOffsets: number[] = [];
      for (const child of node.children) {
        if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
        if (child.localName === 'br') {
          softBreakOffsets.push(scalarOffset);
          scalarOffset++;
        } else if (child.localName === 'r') {
          scalarOffset += [...runText(child)].length;
        }
      }
      if (softBreakOffsets.length) paragraph.softBreakOffsets = softBreakOffsets;
      return paragraph;
    });
    const insets = px(91440 + 91440) * 0;
    void insets;
    const innerWidth = Math.max(4, width - item.body.insetL - item.body.insetR);
    const innerHeight = Math.max(4, height - item.body.insetT - item.body.insetB);
    let used = 0;
    for (const paragraph of item.paragraphs) {
      used += (paragraph.spaceBeforePx ?? 0) + (paragraph.spaceAfterPx ?? 0);
      for (const _line of wrapParagraph(paragraph, innerWidth, context.fonts)) {
        used += paragraphLineHeight(paragraph);
        void _line;
      }
      used -= (paragraph.softBreakOffsets?.length ?? 0) * paragraphLineHeight(paragraph) * 0.25;
    }
    item.textOccupancyRatio = used / innerHeight;
    if (used > innerHeight + 2) item.overflow = true;
    if (item.paragraphs.some(hasComplexScript)) visuals.add('text.bidi');
  }
  return item;
}

function hasComplexScript(paragraph: DisplayParagraph): boolean {
  return paragraph.runs.some((run) => /[\u0590-\u08FF\u200F]/.test(run.text));
}

// ---------------------------------------------------------------------------
// Display list assembly

function collectShapes(
  root: XmlElement,
  sourcePart: string,
  context: SlideContext,
  parts: PartMap,
  decoration: boolean,
  ids: Map<string, string>,
  visuals: Set<string>
): DisplayItem[] {
  const items: DisplayItem[] = [];
  const groups: GroupFrame[] = [];
  const claimed = decoration
    ? [
        ...elementsByNs(context.slide, NS.presentation, 'sp'),
        ...elementsByNs(context.slide, NS.presentation, 'pic'),
        ...elementsByNs(context.slide, NS.presentation, 'graphicFrame')
      ]
        .map((shape) => phOf(shape))
        .filter((ph): ph is PhRef => ph !== undefined)
    : [];
  const walk = (node: XmlElement): void => {
    if (node.ns === NS.presentation && node.localName === 'grpSp') {
      const xfrm = xfrmOf(node);
      const offX = xfrm?.off ? Number(attr(xfrm.off, 'x') ?? '0') : 0;
      const offY = xfrm?.off ? Number(attr(xfrm.off, 'y') ?? '0') : 0;
      const extX = xfrm?.ext ? Number(attr(xfrm.ext, 'cx') ?? '1') : 1;
      const extY = xfrm?.ext ? Number(attr(xfrm.ext, 'cy') ?? '1') : 1;
      const chOffX = xfrm?.chOff ? Number(attr(xfrm.chOff, 'x') ?? '0') : 0;
      const chOffY = xfrm?.chOff ? Number(attr(xfrm.chOff, 'y') ?? '0') : 0;
      const chExtX = xfrm?.chExt
        ? Math.max(1, Number(attr(xfrm.chExt, 'cx') ?? '1'))
        : Math.max(1, extX);
      const chExtY = xfrm?.chExt
        ? Math.max(1, Number(attr(xfrm.chExt, 'cy') ?? '1'))
        : Math.max(1, extY);
      groups.push({ offX, offY, chOffX, chOffY, scaleX: extX / chExtX, scaleY: extY / chExtY });
      for (const child of node.children) {
        if (child.kind === 'element') walk(child);
      }
      groups.pop();
      return;
    }
    if (
      node.ns !== NS.presentation ||
      !['sp', 'pic', 'graphicFrame', 'cxnSp'].includes(node.localName)
    )
      return;
    // A layout or master placeholder stays visible until the slide provides its own instance.
    const inherited = decoration ? phOf(node) : undefined;
    if (inherited && claimed.some((ph) => matchesPh(ph, inherited))) return;
    const nameNode = elementsByNs(node, NS.presentation, 'cNvPr')[0];
    const sourceId = (nameNode && attr(nameNode, 'id')) ?? '';
    const name = (nameNode && attr(nameNode, 'name')) ?? node.localName;
    const elementId = ids.get(`${sourceId}:${name}`) ?? '';
    if (node.localName === 'sp' || node.localName === 'cxnSp') {
      const item = convertShape(
        node,
        context,
        parts,
        sourcePart,
        groups,
        elementId,
        decoration,
        visuals
      );
      if (item) items.push(item);
      return;
    }
    let xfrm = xfrmOf(node);
    if (!xfrm?.off || !xfrm?.ext) {
      const ph = phOf(node);
      const inherited = ph
        ? [findPhShape(context.layout, ph), findPhShape(context.master, ph)]
            .map((candidate) => candidate && xfrmOf(candidate))
            .find((candidate) => candidate?.off && candidate?.ext)
        : undefined;
      if (inherited) xfrm = inherited;
    }
    if (!xfrm?.off || !xfrm?.ext) return;
    const [xEmu, yEmu] = mapPoint(
      groups,
      Number(attr(xfrm.off, 'x') ?? '0'),
      Number(attr(xfrm.off, 'y') ?? '0')
    );
    const [cxEmu, cyEmu] = mapSize(
      groups,
      Number(attr(xfrm.ext, 'cx') ?? '0'),
      Number(attr(xfrm.ext, 'cy') ?? '0')
    );
    if (cxEmu <= 0 || cyEmu <= 0) return;
    const x = px(xEmu),
      y = px(yEmu),
      width = px(cxEmu),
      height = px(cyEmu);
    if (node.localName === 'pic') {
      const media = resolvePicture(parts, sourcePart, node, visuals);
      items.push({
        elementId,
        kind: 'picture',
        name,
        decoration: decoration || undefined,
        x,
        y,
        width,
        height,
        rotationDeg: xfrm.rot || undefined,
        flipH: xfrm.flipH || undefined,
        flipV: xfrm.flipV || undefined,
        imageUrl: media.imageUrl,
        vectorSvg: media.vectorSvg,
        crop: srcRectOf(node),
        lum: lumOf(node),
        transparency: transparencyOf(node),
        grayscale: grayscaleOf(node),
        missingMedia: media.imageUrl || media.vectorSvg ? undefined : true
      });
      return;
    }
    const graphic = directChildren(node, NS.drawing, 'graphic')[0];
    const data = graphic && directChildren(graphic, NS.drawing, 'graphicData')[0];
    const uri = (data && attr(data, 'uri')) ?? '';
    const chart = /\/chart$/i.test(uri) || uri.includes('/chart');
    const smartArt = /diagram/i.test(uri);
    const item: DisplayItem = {
      elementId,
      kind: 'graphicFrame',
      name,
      decoration: decoration || undefined,
      x,
      y,
      width,
      height,
      chart: chart || undefined,
      smartArt: smartArt || undefined
    };
    if (chart && data) {
      const rid =
        attr(elementsByNs(data, NS.chart, 'chart')[0] ?? data, 'id', NS.relationships) ??
        attr(elementsByNs(data, NS.chart, 'chart')[0] ?? data, 'id');
      const bytes = relatedById(parts, sourcePart, rid);
      const root = bytes ? parseXml(bytes) : undefined;
      item.chartView = root
        ? parseChart(root, (fill) => css(childColor(fill, context.theme)))
        : undefined;
      if (!item.chartView)
        visuals.add(root ? (chartHasUnsupportedType(root) ?? 'chart.render') : 'chart.render');
    } else if (smartArt && data) {
      const rid =
        attr(elementsByNs(data, NS.diagram, 'relIds')[0] ?? data, 'dm', NS.relationships) ??
        attr(elementsByNs(data, NS.diagram, 'relIds')[0] ?? data, 'dm');
      const bytes = relatedById(parts, sourcePart, rid);
      const root = bytes ? parseXml(bytes) : undefined;
      item.smartArtView = root ? parseSmartArt(root) : undefined;
      if (!item.smartArtView) visuals.add('smartArt.render');
      else visuals.add('smartArt.layout');
    } else item.table = parseTable(node, context, x, y, width);
    if (!chart && !smartArt && !item.table) {
      visuals.add('graphicFrame.unknown');
      item.name = name || 'graphic';
    }
    items.push(item);
  };
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (tree) {
    for (const child of tree.children) {
      if (child.kind === 'element') walk(child);
    }
  }
  return items;
}

function backgroundOf(
  context: SlideContext,
  parts: PartMap,
  visuals: Set<string>
): { backgroundColor?: string; backgroundImage?: string; backgroundFill?: DisplayFill } {
  const layers: Array<[XmlElement | undefined, string | undefined]> = [
    [context.slide, context.slidePart],
    [context.layout, context.layoutPart],
    [context.master, context.masterPart]
  ];
  for (const [root, sourcePart] of layers) {
    if (!root || !sourcePart) continue;
    const bg = elementsByNs(root, NS.presentation, 'bg')[0];
    if (!bg) continue;
    const properties = directChildren(bg, NS.presentation, 'bgPr')[0];
    const fill = properties && parseFill(properties, context.theme, parts, sourcePart, visuals);
    if (fill?.kind === 'image' && fill.imageUrl)
      return { backgroundImage: fill.imageUrl, backgroundFill: fill };
    if (fill?.kind === 'solid' && fill.color)
      return { backgroundColor: fill.color, backgroundFill: fill };
    if (fill?.kind === 'gradient' && fill.stops?.length)
      return { backgroundColor: fill.stops[0]!.color, backgroundFill: fill };
    if (fill?.kind === 'pattern') return { backgroundFill: fill };
    const reference = directChildren(bg, NS.presentation, 'bgRef')[0];
    const color = reference && css(childColor(reference, context.theme));
    if (color) return { backgroundColor: color };
  }
  return {};
}

function modelElementIds(model: DocumentModel, slideId: string): Map<string, string> {
  const slide = model.slides.find((item) => item.slideId === slideId);
  const ids = new Map<string, string>();
  if (!slide) return ids;
  for (const element of slide.elements) {
    ids.set(`${element.sourceId}:${element.name}`, element.elementId);
  }
  return ids;
}

export function displayList(model: DocumentModel, slideId: string, parts: PartMap): DisplayList {
  const context = contextForSlide(model, slideId, parts);
  const ids = modelElementIds(model, slideId);
  const fonts = fontsFromParts(parts);
  context.fonts = fonts;
  const visuals = new Set<string>();
  const showInheritedShapes = (layer: XmlElement | undefined) =>
    !layer || !['0', 'false'].includes(attr(layer, 'showMasterSp') ?? '');
  const showLayout = showInheritedShapes(context.slide);
  const decorations = [
    ...(showLayout && context.layout
      ? collectShapes(
          context.layout,
          context.layoutPart ?? '',
          context,
          parts,
          true,
          new Map(),
          visuals
        )
      : []),
    ...(showLayout && showInheritedShapes(context.layout) && context.master
      ? collectShapes(
          context.master,
          context.masterPart ?? '',
          context,
          parts,
          true,
          new Map(),
          visuals
        )
      : [])
  ];
  const slideItems = collectShapes(
    context.slide,
    context.slidePart,
    context,
    parts,
    false,
    ids,
    visuals
  );
  const items = [...decorations, ...slideItems];
  const modeled = model.slides.find((item) => item.slideId === slideId)?.elements ?? [];
  const rendered = new Set(slideItems.map((item) => item.elementId).filter(Boolean));
  const missing = modeled.map((element) => element.elementId).filter((id) => !rendered.has(id));
  return {
    slideId,
    width: Math.round(model.pageWidthEmu / EMU_PER_PX),
    height: Math.round(model.pageHeightEmu / EMU_PER_PX),
    items,
    profile: 'high-fidelity-vector',
    ...backgroundOf(context, parts, visuals),
    coverage: { total: modeled.length, rendered: rendered.size, missing },
    unsupportedVisuals: [...visuals].sort(),
    fonts
  };
}

export function buildRenderTree(model: DocumentModel, slideId: string, parts: PartMap): RenderTree {
  return displayList(model, slideId, parts);
}
