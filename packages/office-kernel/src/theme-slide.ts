import { swimlaneShapes } from './swimlane.js';
import { isRelationshipDiagram, relationshipShapes } from './relationship-diagrams.js';
import { branchConnector } from './branch-connector.js';
import {
  briefingBody,
  fitBriefingLine,
  usesBriefingTheme,
  wrappedLines,
  type SlideLine
} from './briefing.js';
/** Fill a shipped layout. Geometry comes from the layout part, not from a generated shape. */
import { utf8Encode } from './bytes.js';
import type { KernelHost } from './host.js';
import { textOccupancy, type ElementModel } from './model.js';
import { OfficeError } from './protocol.js';
import {
  applyBytePatches,
  attr,
  directChildren,
  elementsByNs,
  NS,
  parseXml,
  type XmlElement
} from './xml.js';
import { parseZip, readPartBytes, zipFromParts } from './zip.js';

interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

export interface LayoutGeometry {
  briefing?: boolean;
  name: string;
  part: string;
  title: Box;
  bodies: Box[];
  titlePt: number;
  bodyPt: number;
}

const stored: KernelHost = {
  sha256: () => 'stored-theme',
  inflate() {
    throw new OfficeError('packageInvalid', 'Theme packages are stored uncompressed.');
  }
};

function boxOf(shape: ReturnType<typeof parseXml>): Box | undefined {
  const xfrm =
    elementsByNs(shape, NS.drawing, 'xfrm')[0] ?? elementsByNs(shape, NS.presentation, 'xfrm')[0];
  if (!xfrm) return undefined;
  const off = directChildren(xfrm, NS.drawing, 'off')[0];
  const ext = directChildren(xfrm, NS.drawing, 'ext')[0];
  if (!off || !ext) return undefined;
  return {
    x: Number(attr(off, 'x') ?? 0),
    y: Number(attr(off, 'y') ?? 0),
    cx: Number(attr(ext, 'cx') ?? 0),
    cy: Number(attr(ext, 'cy') ?? 0)
  };
}

function pointSize(shape: ReturnType<typeof parseXml>, fallback: number): number {
  const run =
    elementsByNs(shape, NS.drawing, 'rPr')[0] ?? elementsByNs(shape, NS.drawing, 'endParaRPr')[0];
  const size = run ? Number(attr(run, 'sz')) : NaN;
  return Number.isFinite(size) && size > 0 ? size / 100 : fallback;
}

function placeholder(
  shape: ReturnType<typeof parseXml>
): { type: string; idx: string } | undefined {
  const nvPr = elementsByNs(shape, NS.presentation, 'nvPr')[0];
  const ph = nvPr && elementsByNs(nvPr, NS.presentation, 'ph')[0];
  if (!ph) return undefined;
  return { type: attr(ph, 'type') ?? 'body', idx: attr(ph, 'idx') ?? '0' };
}

export interface LayoutMediaSlot {
  type: 'pic' | 'chart' | 'tbl';
  idx: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  geom: string;
  crop?: string;
}

function relsPath(part: string): string {
  const slash = part.lastIndexOf('/');
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

function resolveRel(source: string, target: string): string {
  const path = target.startsWith('/')
    ? target.slice(1)
    : source.slice(0, source.lastIndexOf('/') + 1) + target;
  const components: string[] = [];
  for (const item of path.split('/')) {
    if (!item || item === '.') continue;
    if (item === '..') components.pop();
    else components.push(item);
  }
  return components.join('/');
}

/** A data layout can offer chart and table as alternatives in the same rectangle.
 * When composing both, materialize two editable frames so neither hides the other. */
export function dataMediaSlot(
  parts: Map<string, Uint8Array>,
  slide: string,
  kind: 'chart' | 'tbl',
  share = false
): LayoutMediaSlot | undefined {
  const slot = slideLayoutMedia(parts, slide, kind);
  if (!slot) return;
  if (!share) {
    // Use the caption area only on a title-only data slide. Existing content keeps its space.
    const bytes = parts.get(slide);
    if (bytes && usesBriefingTheme(parts)) {
      const data = layoutGeometry(parts, 'data');
      const caption = data?.bodies[0];
      if (caption && data?.part === layoutPartForSlide(parts, slide)) {
        const tree = elementsByNs(parseXml(bytes), NS.presentation, 'spTree')[0];
        const shapes =
          tree?.children.filter(
            (node) => node.kind === 'element' && !['nvGrpSpPr', 'grpSpPr'].includes(node.localName)
          ) ?? [];
        const title = shapes[0];
        if (
          shapes.length === 1 &&
          title?.kind === 'element' &&
          placeholder(title)?.type === 'title'
        )
          return { ...slot, cy: caption.y + caption.cy - slot.y };
      }
    }
    return slot;
  }
  const other = slideLayoutMedia(parts, slide, kind === 'chart' ? 'tbl' : 'chart');
  if (
    !other ||
    slot.x !== other.x ||
    slot.y !== other.y ||
    slot.cx !== other.cx ||
    slot.cy !== other.cy
  )
    return slot;
  const chartWidth = Math.floor(slot.cx * 0.55);
  const offset = chartWidth + Math.ceil(slot.cx * 0.04);
  return kind === 'chart'
    ? { ...slot, cx: chartWidth }
    : { ...slot, x: slot.x + offset, cx: slot.cx - offset };
}

/** Picture, chart, or table placeholder of the layout this slide uses. */
export function slideLayoutMedia(
  parts: Map<string, Uint8Array>,
  slidePart: string,
  type: 'pic' | 'chart' | 'tbl'
): LayoutMediaSlot | undefined {
  const relBytes = parts.get(relsPath(slidePart));
  if (!relBytes) return undefined;
  const layoutRel = elementsByNs(parseXml(relBytes), NS.packageRelationships, 'Relationship').find(
    (item) => (attr(item, 'Type') ?? '').endsWith('/slideLayout')
  );
  if (!layoutRel) return undefined;
  const layoutBytes = parts.get(resolveRel(slidePart, attr(layoutRel, 'Target') ?? ''));
  if (!layoutBytes) return undefined;
  for (const shape of elementsByNs(parseXml(layoutBytes), NS.presentation, 'sp')) {
    const mark = placeholder(shape);
    const box = boxOf(shape);
    if (!mark || mark.type !== type || !box) continue;
    const named = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
    const described = named ? attr(named, 'descr') : undefined;
    const geomNode = elementsByNs(shape, NS.drawing, 'prstGeom')[0];
    return {
      type,
      idx: mark.idx,
      x: box.x,
      y: box.y,
      cx: box.cx,
      cy: box.cy,
      geom: (geomNode && attr(geomNode, 'prst')) || 'rect',
      ...(described?.startsWith('srcRect:') ? { crop: described.slice('srcRect:'.length) } : {})
    };
  }
  return undefined;
}

function patchAttr(
  element: XmlElement,
  localName: string,
  value: string,
  patches: Array<{ start: number; end: number; bytes: Uint8Array }>
): void {
  const found = element.attrs.find((item) => item.localName === localName && item.ns === '');
  if (!found || found.value === value) return;
  patches.push({ start: found.valueStart, end: found.valueEnd, bytes: utf8Encode(value) });
}

function layoutPartForSlide(parts: Map<string, Uint8Array>, slidePart: string): string | undefined {
  const relBytes = parts.get(relsPath(slidePart));
  if (!relBytes) return undefined;
  const layoutRel = elementsByNs(parseXml(relBytes), NS.packageRelationships, 'Relationship').find(
    (item) => (attr(item, 'Type') ?? '').endsWith('/slideLayout')
  );
  if (!layoutRel) return undefined;
  const target = resolveRel(slidePart, attr(layoutRel, 'Target') ?? '');
  return parts.has(target) ? target : undefined;
}

function layoutTypeSize(layout: Uint8Array): { title: number; body: number } {
  let title = 32;
  let body = 18;
  let sawBody = false;
  for (const shape of elementsByNs(parseXml(layout), NS.presentation, 'sp')) {
    const mark = placeholder(shape);
    if (!mark) continue;
    if (mark.type === 'title' || mark.type === 'ctrTitle') title = pointSize(shape, 32);
    else if (mark.type === 'body' && !sawBody) {
      body = pointSize(shape, 18);
      sawBody = true;
    }
  }
  return { title, body };
}

/** Title and body placeholders take the font size of the layout they now use. */
export function adoptLayoutTypeSize(parts: Map<string, Uint8Array>, onlySlide?: string): void {
  for (const name of [...parts.keys()]) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    if (onlySlide && name !== onlySlide) continue;
    const source = parts.get(name);
    const layoutName = layoutPartForSlide(parts, name);
    const layout = layoutName ? parts.get(layoutName) : undefined;
    if (!source || !layout) continue;
    const type = layoutTypeSize(layout);
    const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
    for (const shape of elementsByNs(parseXml(source), NS.presentation, 'sp')) {
      const mark = placeholder(shape);
      if (!mark) continue;
      const size =
        mark.type === 'title' || mark.type === 'ctrTitle'
          ? type.title
          : mark.type === 'body'
            ? type.body
            : undefined;
      if (size === undefined) continue;
      for (const run of [
        ...elementsByNs(shape, NS.drawing, 'rPr'),
        ...elementsByNs(shape, NS.drawing, 'endParaRPr')
      ]) {
        const face = directChildren(run, NS.drawing, 'latin')[0];
        const isBodyHeading =
          mark.type === 'body' &&
          attr(run, 'b') === '1' &&
          face &&
          attr(face, 'typeface') === '+mj-lt';
        patchAttr(run, 'sz', String(Math.round((isBodyHeading ? size + 3 : size) * 100)), patches);
      }
    }
    if (patches.length > 0) parts.set(name, applyBytePatches(source, patches));
  }
}

export function tableSizeAttributes(
  table: XmlElement,
  cx: number,
  cy: number
): Array<[XmlElement, string, number]> {
  const pairs: Array<[XmlElement, string, number]> = [];
  // Table row heights and grid widths are native dimensions, not children
  // scaled by the graphic frame. Update both so preview and PowerPoint agree.
  const grid = directChildren(table, NS.drawing, 'tblGrid')[0];
  if (!grid) throw new OfficeError('unsupportedFeature', 'Table has no explicit column grid.');
  for (const [nodes, name, target] of [
    [directChildren(table, NS.drawing, 'tr'), 'h', cy],
    [directChildren(grid, NS.drawing, 'gridCol'), 'w', cx]
  ] as const) {
    const sizes = nodes.map((node) => Number(attr(node, name)));
    const total = sizes.reduce((sum, value) => sum + value, 0);
    if (
      !nodes.length ||
      !Number.isSafeInteger(total) ||
      sizes.some((value) => !Number.isSafeInteger(value) || value <= 0)
    ) {
      throw new OfficeError('unsupportedFeature', 'Table has incomplete native dimensions.');
    }
    let cumulative = 0,
      previous = 0;
    for (let index = 0; index < nodes.length; index += 1) {
      cumulative += sizes[index]!;
      // Rounded cumulative boundaries avoid drift on non-divisible sizes.
      const boundary =
        index === nodes.length - 1 ? target : Math.round(target * (cumulative / total));
      const size = boundary - previous;
      if (size < 1)
        throw new OfficeError(
          'operationInvalid',
          'Table is too small to retain all rows and columns.'
        );
      pairs.push([nodes[index]!, name, size]);
      previous = boundary;
    }
  }
  return pairs;
}

/** Move filled picture, chart and table placeholders onto the layout this slide now uses. */
export function realignSlideMedia(parts: Map<string, Uint8Array>, onlySlide?: string): string[] {
  const unmatched: string[] = [];
  for (const name of [...parts.keys()]) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    if (onlySlide && name !== onlySlide) continue;
    const source = parts.get(name);
    if (!source) continue;
    const root = parseXml(source);
    const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
    const frames = elementsByNs(root, NS.presentation, 'graphicFrame');
    const mediaTypes = new Set(frames.map((frame) => placeholder(frame)?.type));
    const hasPair = mediaTypes.has('chart') && mediaTypes.has('tbl');
    for (const shape of [...elementsByNs(root, NS.presentation, 'pic'), ...frames]) {
      const mark = placeholder(shape);
      if (!mark || (mark.type !== 'pic' && mark.type !== 'chart' && mark.type !== 'tbl')) continue;
      const slot =
        mark.type === 'pic'
          ? slideLayoutMedia(parts, name, mark.type)
          : dataMediaSlot(parts, name, mark.type, hasPair);
      const named = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
      const label = (named && attr(named, 'name')) || `${mark.type}:${mark.idx}`;
      if (!slot || slot.idx !== mark.idx) {
        unmatched.push(label);
        continue;
      }
      const xfrm =
        elementsByNs(shape, NS.drawing, 'xfrm')[0] ??
        elementsByNs(shape, NS.presentation, 'xfrm')[0];
      const off = xfrm && directChildren(xfrm, NS.drawing, 'off')[0];
      const ext = xfrm && directChildren(xfrm, NS.drawing, 'ext')[0];
      if (off && ext) {
        if (
          hasPair &&
          mark.type === 'tbl' &&
          (Number(attr(ext, 'cx')) !== slot.cx || Number(attr(ext, 'cy')) !== slot.cy)
        ) {
          const table = elementsByNs(shape, NS.drawing, 'tbl')[0];
          if (table) {
            for (const [node, attribute, value] of tableSizeAttributes(table, slot.cx, slot.cy)) {
              patchAttr(node, attribute, String(value), patches);
            }
          }
        }
        patchAttr(off, 'x', String(slot.x), patches);
        patchAttr(off, 'y', String(slot.y), patches);
        patchAttr(ext, 'cx', String(slot.cx), patches);
        patchAttr(ext, 'cy', String(slot.cy), patches);
      }
      if (mark.type !== 'pic') continue;
      const geom = elementsByNs(shape, NS.drawing, 'prstGeom')[0];
      if (geom && /^[A-Za-z0-9]+$/.test(slot.geom)) patchAttr(geom, 'prst', slot.geom, patches);
      const crop = slot.crop?.split(',') ?? [];
      const keys = ['l', 't', 'r', 'b'];
      const rect = elementsByNs(shape, NS.drawing, 'srcRect')[0];
      if (
        rect &&
        crop.length === 4 &&
        crop.every((pair, index) => new RegExp(`^${keys[index]}=\\d+$`).test(pair))
      ) {
        crop.forEach((pair, index) =>
          patchAttr(rect, keys[index]!, pair.slice(pair.indexOf('=') + 1), patches)
        );
      }
    }
    if (patches.length > 0) parts.set(name, applyBytePatches(source, patches));
  }
  return unmatched;
}

export function layoutGeometry(
  parts: Map<string, Uint8Array>,
  layoutName: string
): LayoutGeometry | undefined {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name)) continue;
    const root = parseXml(bytes);
    const canvas = elementsByNs(root, NS.presentation, 'cSld')[0];
    if (!canvas || attr(canvas, 'name') !== layoutName) continue;
    let title: Box | undefined;
    let titlePt = 32;
    let bodyPt = 18;
    const bodies: Array<{ idx: number; box: Box }> = [];
    for (const shape of elementsByNs(root, NS.presentation, 'sp')) {
      const mark = placeholder(shape);
      const box = boxOf(shape);
      if (!mark || !box) continue;
      if (mark.type === 'title' || mark.type === 'ctrTitle') {
        title = box;
        titlePt = pointSize(shape, 32);
      } else if (mark.type === 'body') {
        if (bodies.length === 0) bodyPt = pointSize(shape, 18);
        bodies.push({ idx: Number(mark.idx) || 0, box });
      }
    }
    if (!title) return undefined;
    bodies.sort((a, b) => a.idx - b.idx);
    return {
      name: layoutName,
      briefing: usesBriefingTheme(parts),
      part: name,
      title,
      titlePt,
      bodyPt,
      bodies: bodies.map((item) => item.box)
    };
  }
  return undefined;
}

function measurePlaceholder(box: Box, text: string, fontSizePt: number, labeled = false) {
  const element = {
    cxEmu: box.cx,
    cyEmu: box.cy,
    fontSize: (fontSizePt * 4) / 3,
    text
  } as ElementModel;
  const paragraphs =
    labeled && text.includes('\n')
      ? text.split('\n').map((line, index) => ({
          text: line,
          fontSizePt: index === 0 ? fontSizePt + 3 : fontSizePt
        }))
      : [{ text, fontSizePt }];
  return textOccupancy(element, paragraphs);
}

function spareHeightPt(
  box: Box,
  text: string,
  fontSizePt: number,
  layout: string,
  labeled = false
): number {
  if (!text) return 0;
  const fit = measurePlaceholder(box, text, fontSizePt, labeled);
  if (fit.ratio > 1.02 && (labeled || fit.estimatedLines > fit.estimatedMaxLines))
    throw new OfficeError(
      'operationInvalid',
      `${layout} 的占位符放不下这段内容。请改版式或拆页，不要删掉内容。`
    );
  return Math.max(0, fit.availableHeightPt - fit.estimatedHeightPt);
}

function esc(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function placeholderShape(
  id: number,
  name: string,
  type: string,
  idx: string | undefined,
  text: string,
  size: number,
  spareHeight = 0,
  headingFirst = false,
  box?: Box,
  style?: { lines: SlideLine[]; gapPt?: number; anchor?: 'b' | 'ctr'; topPt?: number }
): string {
  const mark = `<p:ph type="${type}"${idx ? ` idx="${idx}"` : ''}/>`;
  const lines: SlideLine[] =
    style?.lines ??
    text.split('\n').map((line, index) => {
      const heading = headingFirst && text.includes('\n') && index === 0;
      return {
        text: line,
        fontSizePt: heading ? size + 3 : size,
        bold: type === 'title' || heading
      };
    });
  // Space separate points within the available box. Keep tight layouts and titles intact.
  const gap =
    lines.length > 1
      ? Math.floor(100 * Math.min(style?.gapPt ?? size * 0.4, spareHeight / (lines.length - 1)))
      : 0;
  const separator = gap ? `<a:pPr><a:spcBef><a:spcPts val="${gap}"/></a:spcBef></a:pPr>` : '';
  const body = text
    ? lines
        .map(({ text: line, bold, fontSizePt: sizePt, accent }, index) => {
          const font = bold ? '+mj' : '+mn';
          const spacing = index ? separator : '';
          return `<a:p>${spacing}<a:r><a:rPr lang="zh-CN" sz="${sizePt * 100}"${bold ? ' b="1"' : ''}><a:solidFill><a:schemeClr val="${accent ? 'accent1' : 'dk1'}"/></a:solidFill><a:latin typeface="${font}-lt"/><a:ea typeface="${font}-ea"/></a:rPr><a:t>${esc(line)}</a:t></a:r></a:p>`;
        })
        .join('')
    : `<a:p><a:endParaRPr lang="zh-CN" sz="${size * 100}"/></a:p>`;
  // Branch nodes have slide-local geometry so PowerPoint can move them and reroute their connectors.
  const paint =
    type === 'title'
      ? '<a:noFill/><a:ln><a:noFill/></a:ln>'
      : '<a:solidFill><a:schemeClr val="lt2"/></a:solidFill><a:ln w="12700"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln>';
  const properties = box
    ? `<p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${paint}</p:spPr>`
    : '<p:spPr/>';
  const position = style?.anchor
    ? ` anchor="${style.anchor}"`
    : style?.topPt
      ? ` tIns="${Math.round(style.topPt * 12700)}"`
      : box && type !== 'title'
        ? ' anchor="ctr" lIns="146050" rIns="146050"'
        : '';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/><p:cNvSpPr/><p:nvPr>${mark}</p:nvPr></p:nvSpPr>${properties}<p:txBody><a:bodyPr wrap="square"${position}/><a:lstStyle/>${body}</p:txBody></p:sp>`;
}

/** Share extra lines across the body placeholders. A title-only layout cannot take a body. */
function bodySlots(lines: string[], slotCount: number): string[] {
  if (lines.length <= slotCount) return lines;
  const size = Math.ceil(lines.length / slotCount);
  return Array.from({ length: slotCount }, (_, index) =>
    lines.slice(index * size, (index + 1) * size).join('\n')
  ).filter((text) => text !== '');
}

export function placeholderSlideXml(
  geometry: LayoutGeometry,
  content: { title: string; bodies?: string[] }
): Uint8Array {
  const bodies = content.bodies ?? [];
  const swimlane = geometry.name === 'swimlane' && geometry.bodies[0];
  const slots = swimlane
    ? []
    : geometry.bodies.length === 0
      ? bodies
      : bodySlots(bodies, geometry.bodies.length);
  if (slots.length > geometry.bodies.length)
    throw new OfficeError(
      'operationInvalid',
      '当前版式只有标题，正文占位符不够。请为本页选用有正文框的版式并保留原文后重试。'
    );
  const layout = geometry.name;
  const labeledBodies =
    ['steps', 'case-study', 'decision', 'branch', 'columns', 'comparison'].includes(
      geometry.name
    ) || isRelationshipDiagram(layout);
  // Keep a one-line conclusion in its title placeholder when it fits at a readable size.
  let titlePt = geometry.titlePt;
  const cover = geometry.briefing && layout === 'cover';
  const figure = !!geometry.briefing && layout === 'figure';
  const titleLines = (fontSizePt: number) =>
    wrappedLines(content.title, fontSizePt, geometry.title.cx, true).length;
  if (cover || (geometry.briefing && layout === 'section')) {
    titlePt = cover ? 48 : 40;
    while (titlePt > geometry.titlePt && titleLines(titlePt) > 1) titlePt--;
    if (cover && titleLines(titlePt) > 1) titlePt = 42;
  }
  const minimumTitle = Math.min(titlePt, layout === 'canvas' ? 14 : 24);
  while (
    titlePt > minimumTitle &&
    (measurePlaceholder(geometry.title, content.title, titlePt).ratio > 1.02 ||
      (geometry.briefing &&
        layout !== 'canvas' &&
        titleLines(titlePt) * titlePt * 1.2 > geometry.title.cy / 12700 - 8))
  )
    titlePt = Math.max(minimumTitle, titlePt - 1);
  spareHeightPt(geometry.title, content.title, titlePt, `${layout} 标题「${content.title}」`);
  const branch =
    geometry.name === 'branch' &&
    slots.length === 3 &&
    geometry.bodies.length === 3 &&
    geometry.bodies
      .slice(1)
      .every((box) => box.x >= geometry.bodies[0]!.x + geometry.bodies[0]!.cx);
  const bodyBoxes = geometry.bodies.map((box) =>
    branch ? { ...box, cx: box.cx - 11 * 12700 } : box
  );
  let bodyPt = geometry.bodyPt;
  if (labeledBodies) {
    // Use one type scale across peer nodes. Keep a readable floor, then report the exact box.
    const minimum = Math.min(geometry.bodyPt, 15);
    while (
      bodyPt > minimum &&
      slots.some(
        (text, index) => measurePlaceholder(bodyBoxes[index]!, text, bodyPt, true).ratio > 1
      )
    )
      bodyPt = Math.max(minimum, bodyPt - 1);
  }
  const emphasis = slots.map((text, index) => {
    if (!geometry.briefing) return;
    const box = bodyBoxes[index]!;
    const lines = briefingBody(layout, text.split('\n'), index, bodyPt)?.map((line) =>
      fitBriefingLine(line, box.cx)
    );
    if (!lines) return;
    const fit = textOccupancy({ cxEmu: box.cx, cyEmu: box.cy, fontSize: (bodyPt * 4) / 3 }, lines);
    const available = fit.availableHeightPt - fit.estimatedHeightPt;
    const gapPt = Math.min(
      layout === 'bullets' ? 20 : 12,
      Math.floor(available / Math.max(1, lines.length - 1))
    );
    const free = available - gapPt * (lines.length - 1);
    if (available < 0) return;
    return { lines, gapPt, free };
  });
  const minFree = Math.min(...emphasis.map((item) => item?.free ?? -1));
  const paired = layout === 'comparison' || layout === 'columns';
  const bodyStyle = (index: number) => {
    const item = emphasis[index];
    if (!item || minFree < 0) return;
    if (layout === 'bullets')
      return { ...item, topPt: 4 + minFree * (item.lines.length === 1 ? 0.42 : 0.32) };
    if (paired) return { ...item, topPt: 4 + minFree * 0.4 };
    return item;
  };
  const titleStyle =
    cover || figure
      ? {
          anchor: figure ? ('ctr' as const) : ('b' as const),
          lines: [{ text: content.title, fontSizePt: titlePt, bold: true, accent: figure }]
        }
      : undefined;
  const shapes = [
    placeholderShape(
      2,
      'Title',
      'title',
      undefined,
      content.title,
      titlePt,
      0,
      false,
      layout === 'canvas' ? geometry.title : undefined,
      titleStyle
    ),
    ...(swimlane ? [swimlaneShapes(swimlane, bodies)] : []),
    ...(isRelationshipDiagram(layout) ? [relationshipShapes(layout)] : []),
    ...(branch
      ? geometry.bodies
          .slice(1)
          .map((end, i) => branchConnector(geometry.bodies[0]!, end, 3, 4 + i, 6 + i))
      : []),
    ...slots.map((text, index) =>
      placeholderShape(
        3 + index,
        `Body ${index + 1}`,
        'body',
        String(index + 1),
        text,
        bodyPt,
        spareHeightPt(
          bodyBoxes[index]!,
          text,
          bodyPt,
          `${layout} 第 ${index + 1} 个正文框`,
          labeledBodies
        ),
        labeledBodies,
        branch ? geometry.bodies[index] : undefined,
        bodyStyle(index)
      )
    )
  ];
  return utf8Encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
      shapes.join('') +
      `</p:spTree></p:cSld></p:sld>`
  );
}

/** Point one slide at another named layout. Placeholder text stays on the slide. */
export function applySetSlideLayout(
  parts: Map<string, Uint8Array>,
  slidePart: string,
  layoutName: string
): string[] {
  const geometry = layoutGeometry(parts, layoutName);
  if (!geometry) throw new OfficeError('targetMissing', `版式 ${layoutName} 不存在。`);
  const relName = `${slidePart.replace(/^(ppt\/slides\/)/, 'ppt/slides/_rels/')}.rels`;
  const current = parts.get(relName);
  if (!current) throw new OfficeError('packageInvalid', 'Slide has no relationships.');
  const rels = new TextDecoder().decode(current);
  const target = `../slideLayouts/${geometry.part.split('/').pop()}`;
  const next = rels.replace(/(Type="[^"]*\/slideLayout" Target=")[^"]+(")/, `$1${target}$2`);
  if (next === rels) throw new OfficeError('packageInvalid', 'Slide has no layout relationship.');
  parts.set(relName, utf8Encode(next));
  adoptLayoutTypeSize(parts, slidePart);
  const unmatched: string[] = [];
  const layoutMarks = new Set(
    elementsByNs(parseXml(parts.get(geometry.part)!), NS.presentation, 'sp')
      .map(placeholder)
      .filter((mark): mark is { type: string; idx: string } => mark !== undefined)
      .map((mark) => `${mark.type}:${mark.idx}`)
  );
  for (const shape of elementsByNs(parseXml(parts.get(slidePart)!), NS.presentation, 'sp')) {
    const mark = placeholder(shape);
    if (!mark) continue;
    if (layoutMarks.has(`${mark.type}:${mark.idx}`)) continue;
    const named = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
    unmatched.push((named ? attr(named, 'name') : undefined) ?? `${mark.type}:${mark.idx}`);
  }
  for (const label of realignSlideMedia(parts, slidePart)) {
    if (!unmatched.includes(label)) unmatched.push(label);
  }
  return unmatched;
}

export interface ThemeLayoutPlaceholder {
  type: string;
  idx: string;
  maxLines: number;
  cjkPerLine: number;
}

export interface ThemeLayoutEntry {
  name: string;
  part: string;
  placeholders: ThemeLayoutPlaceholder[];
  /** Picture mask and crop, when this layout has a picture placeholder. */
  note?: string;
}

function pictureNote(shape: XmlElement): string | undefined {
  const mark = placeholder(shape);
  if (!mark || mark.type !== 'pic') return undefined;
  const named = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
  const described = named ? attr(named, 'descr') : undefined;
  const geomNode = elementsByNs(shape, NS.drawing, 'prstGeom')[0];
  const geom = (geomNode && attr(geomNode, 'prst')) || 'rect';
  const mask =
    geom === 'roundRect'
      ? '圆角'
      : geom === 'ellipse'
        ? '椭圆'
        : geom === 'round2SameRect'
          ? '同侧圆角'
          : geom === 'snip1Rect'
            ? '切角'
            : geom === 'rect'
              ? '直角'
              : geom;
  const crop = described?.startsWith('srcRect:') ? described.slice('srcRect:'.length) : '';
  const edges = crop.split(',').flatMap((pair) => {
    const [key, raw] = pair.split('=');
    const value = Number(raw);
    const label =
      key === 'l' ? '左' : key === 't' ? '上' : key === 'r' ? '右' : key === 'b' ? '下' : '';
    if (label === '' || !Number.isFinite(value) || value === 0) return [];
    return [`${label} ${value / 1000}%`];
  });
  return [mask, edges.length > 0 ? `裁切 ${edges.join(' ')}` : '']
    .filter((item) => item !== '')
    .join(' ');
}

/** Layouts of an uploaded theme file. Content slides are not the theme inventory. */
export function listThemeLayouts(bytes: Uint8Array, host: KernelHost = stored): ThemeLayoutEntry[] {
  const parts = new Map<string, Uint8Array>();
  for (const entry of parseZip(bytes).entries) parts.set(entry.name, readPartBytes(entry, host));
  return [...parts.keys()]
    .filter((name) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name))
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }))
    .map((part) => {
      const root = parseXml(parts.get(part)!);
      const canvas = elementsByNs(root, NS.presentation, 'cSld')[0];
      const placeholders: ThemeLayoutPlaceholder[] = [];
      for (const shape of elementsByNs(root, NS.presentation, 'sp')) {
        const mark = placeholder(shape);
        const box = boxOf(shape);
        if (!mark || !box) continue;
        const font = pointSize(shape, mark.type === 'title' || mark.type === 'ctrTitle' ? 32 : 18);
        const fit = textOccupancy(
          { cxEmu: box.cx, cyEmu: box.cy, fontSize: font, text: '' } as ElementModel,
          [{ text: '字', fontSizePt: font }]
        );
        placeholders.push({
          type: mark.type,
          idx: mark.idx,
          maxLines: fit.estimatedMaxLines,
          cjkPerLine: fit.approximateCJKPerLine
        });
      }
      const note = elementsByNs(root, NS.presentation, 'sp')
        .map(pictureNote)
        .find((item) => item !== undefined);
      return {
        name: canvas ? (attr(canvas, 'name') ?? part) : part,
        part,
        placeholders,
        ...(note ? { note } : {})
      };
    });
}

export function readStoredPackage(bytes: Uint8Array): Map<string, Uint8Array> {
  const parts = new Map<string, Uint8Array>();
  for (const entry of parseZip(bytes).entries) parts.set(entry.name, readPartBytes(entry, stored));
  return parts;
}

/** A theme file plus one cover slide whose text lives in the layout placeholder. */
export function deckFromTheme(theme: Uint8Array, title: string): Uint8Array {
  const parts = readStoredPackage(theme);
  const geometry = layoutGeometry(parts, 'cover');
  if (!geometry) throw new OfficeError('unsupportedFeature', 'Theme package has no cover layout.');
  parts.set('ppt/slides/slide1.xml', placeholderSlideXml(geometry, { title }));
  parts.set(
    'ppt/slides/_rels/slide1.xml.rels',
    utf8Encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/${geometry.part.split('/').pop()}"/>` +
        `</Relationships>`
    )
  );
  const types = new TextDecoder().decode(parts.get('[Content_Types].xml') ?? new Uint8Array());
  if (!types.includes('/ppt/slides/slide1.xml'))
    parts.set(
      '[Content_Types].xml',
      utf8Encode(
        types.replace(
          '</Types>',
          `<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`
        )
      )
    );
  const rels = new TextDecoder().decode(
    parts.get('ppt/_rels/presentation.xml.rels') ?? new Uint8Array()
  );
  if (!rels.includes('slides/slide1.xml'))
    parts.set(
      'ppt/_rels/presentation.xml.rels',
      utf8Encode(
        rels.replace(
          '</Relationships>',
          `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`
        )
      )
    );
  const pres = new TextDecoder().decode(parts.get('ppt/presentation.xml') ?? new Uint8Array());
  parts.set(
    'ppt/presentation.xml',
    utf8Encode(
      pres.replace('<p:sldIdLst/>', '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>')
    )
  );
  return zipFromParts(Object.fromEntries(parts));
}

/** Content slides filled from a shipped theme file. Layout geometry stays in that file. */
export function themeOverviewDeck(
  theme: Uint8Array,
  pages: Array<{ layout: string; title: string; bodies?: string[] }>
): Uint8Array {
  const parts = readStoredPackage(theme);
  const slideRels: string[] = [];
  const slideIds: string[] = [];
  const typeOverrides: string[] = [];
  pages.forEach((page, index) => {
    const n = index + 1;
    const geometry = layoutGeometry(parts, page.layout);
    if (!geometry) throw new OfficeError('targetMissing', `版式 ${page.layout} 不存在。`);
    parts.set(`ppt/slides/slide${n}.xml`, placeholderSlideXml(geometry, page));
    const layoutFile = geometry.part.split('/').pop();
    parts.set(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      utf8Encode(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/${layoutFile}"/>` +
          `</Relationships>`
      )
    );
    const relId = `rId${n + 1}`;
    slideRels.push(
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`
    );
    slideIds.push(`<p:sldId id="${255 + n}" r:id="${relId}"/>`);
    typeOverrides.push(
      `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );
  });
  const typesName = '[Content_Types].xml';
  const types = new TextDecoder().decode(parts.get(typesName) ?? new Uint8Array());
  parts.set(typesName, utf8Encode(types.replace('</Types>', `${typeOverrides.join('')}</Types>`)));
  const relName = 'ppt/_rels/presentation.xml.rels';
  const rels = new TextDecoder().decode(parts.get(relName) ?? new Uint8Array());
  parts.set(
    relName,
    utf8Encode(rels.replace('</Relationships>', `${slideRels.join('')}</Relationships>`))
  );
  const presName = 'ppt/presentation.xml';
  const pres = new TextDecoder().decode(parts.get(presName) ?? new Uint8Array());
  parts.set(
    presName,
    utf8Encode(pres.replace('<p:sldIdLst/>', `<p:sldIdLst>${slideIds.join('')}</p:sldIdLst>`))
  );
  return zipFromParts(Object.fromEntries(parts));
}
