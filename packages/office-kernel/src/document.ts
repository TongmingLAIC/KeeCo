import { MAX_OFFICE_CONTROL_BYTES } from './resource-budget.js';
import { preserveTextBodyRuns } from './text-body-edit.js';
import { bytesEqual, utf8Decode, utf8Encode } from './bytes.js';
import { coerceCommands } from './coerce-commands.js';
import { standardizeCommands } from './standardize-commands.js';
import { validateCommands } from './validate-command.js';
import { applyDuplicateElement, applyTableColumn, applyTableRow } from './clone-ops.js';
import { applySetSlideLayout } from './theme-slide.js';
import { convertLegacyParts, rearrangeThemeParts } from './theme-package.js';
import { isOfficeThemeId, officeChartStyle } from './theme-ids.js';
import { templateStyleDigests } from './style-parts.js';
import type { KernelHost } from './host.js';
import {
  assertGraphemeBoundary,
  findElement,
  g0Capabilities,
  projectSlide,
  scalarCount,
  scalarSlice,
  textOccupancy,
  type DocumentModel,
  type ElementModel
} from './model.js';
import {
  KERNEL_VERSION,
  OfficeError,
  PROTOCOL_VERSION,
  fidelityStatus,
  type CommandBatch,
  type DocumentCommand,
  type FidelityCertificate,
  type ImpactReport,
  type ReplaceAllTextCommand,
  type ReplaceTextCommand,
  type ReplaceTextRangeCommand,
  type SetTextBodyCommand,
  type SetSoftBreakCommand,
  type SlideTransitionEffect
} from './protocol.js';
import {
  attr,
  applyBytePatches,
  directChildren,
  drawingPrefix,
  elementsByNs,
  parseXml,
  serializeParagraph,
  NS,
  type XmlElement
} from './xml.js';
import {
  applyDeleteSlide,
  applyDuplicateSlide,
  applyInsertChart,
  applyBrandMark,
  applyInsertImage,
  applyInsertSlide,
  applyInsertTable,
  applyMoveSlide,
  applySetNotes,
  applySetSlideHidden,
  applySetSlideBackground,
  applySetSlideFooter,
  applySetSlideNumber,
  applySetSlideTransition,
  applySetChartData,
  applySetTableCell,
  applySetTableColumnWidth,
  applySetTableRowHeight,
  applySetTableCellFill,
  applySetTableStyle,
  applySetTableCellAnchor,
  applySetElementHyperlink,
  applySetPictureCrop,
  applySetTextColumns,
  applySetTextDirection,
  applySetTransform,
  applySetPictureLum,
  applySetShapePreset,
  applySetPictureTransparency,
  applySetPictureGrayscale,
  tableCell,
  nativeText,
  notesPart,
  notesBody,
  nativeElement,
  chartData
} from './package-ops.js';
import {
  parseZip,
  rawCompressedEqual,
  readPartBytes,
  replaceZipParts,
  writeZip,
  type ParsedZip
} from './zip.js';
import { applyGroupElements, applyUngroupElement } from './group-ops.js';
import {
  applyDeleteElement,
  applyElementOrder,
  applyInsertShapes,
  reorderIds,
  applyMasterBackground,
  applySlideSize,
  applySetElementStyle,
  applySetTextRangeStyle,
  applySetParagraphProps,
  applyTheme,
  applyThemeColors,
  applyThemeFonts,
  inspectThemeOfParts
} from './style-ops.js';
import { themeSchemeForParts } from './render.js';

const CONTENT_TYPES = '[Content_Types].xml';
const PACKAGE_RELS = '_rels/.rels';
const OFFICE_DOCUMENT =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const SLIDE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';

export interface OpenedDocument {
  sourceBlob: Uint8Array;
  sourceDigest: string;
  zip: ParsedZip;
  model: DocumentModel;
  parts: Map<string, Uint8Array>;
  host: KernelHost;
}

export interface InspectView {
  protocolVersion: typeof PROTOCOL_VERSION;
  kernelVersion: string;
  sourceDigest: string;
  pageWidthEmu: number;
  pageHeightEmu: number;
  theme: ReturnType<typeof inspectThemeOfParts>;
  masterBackground?: string | undefined;
  /** Names of slide layouts in this package, in file order. */
  layouts: string[];
  slides: Array<{
    slideId: string;
    partName: string;
    orderKey: number;
    hidden?: boolean;
    notes?: string | undefined;
    /** This slide's own footer text (a type="ftr" placeholder), when set. */
    footer?: string | undefined;
    /** True when the slide owns a page-number placeholder (type "sldNum"). */
    slideNumber?: boolean | undefined;
    layout?: string | undefined;
    /** This slide's effective background (#rrggbb) from its own override, layout or master. */
    backgroundColor?: string | undefined;
    /** The slide's show transition, absent when it advances instantly. */
    transition?: { effect: SlideTransitionEffect; durationMs?: number } | undefined;
    /** No title text and no body text. A cover or end slide with a title is not empty. */
    empty: boolean;
    elements: Array<{
      elementId: string;
      kind: ElementModel['kind'] | 'table' | 'chart';
      name: string;
      capability: ElementModel['capability'];
      xEmu: number;
      yEmu: number;
      cxEmu: number;
      cyEmu: number;
      parentId?: string | undefined;
      /** External hyperlink target, resolved from a:hlinkClick, when set. */
      hyperlink?: string | undefined;
      /** Picture crop as percent insets (a:srcRect), when the image is cropped. */
      crop?: { left: number; top: number; right: number; bottom: number } | undefined;
      /** Text column count (a:bodyPr@numCol), when the body flows into >1 column. */
      textColumns?: number | undefined;
      /** Text body direction (a:bodyPr@vert), when it is not the default horz. */
      textDirection?: 'vert' | 'vert270' | 'eaVert' | undefined;
      transformEditable: boolean;
      rotationDeg?: number | undefined;
      flipH?: boolean | undefined;
      flipV?: boolean | undefined;
      /** Picture brightness/contrast adjustment (a:lum), when set. */
      lum?: { brightness: number; contrast: number } | undefined;
      /** A shape's OOXML preset geometry (a:prstGeom@prst), when it has one. */
      shapePreset?: string | undefined;
      /** Picture transparency in percent (a:blip/a:alphaModFix), when faded. */
      transparency?: number | undefined;
      /** True when the picture is rendered in grayscale (a:blip/a:grayscl). */
      grayscale?: boolean | undefined;
      fillColor?: string | undefined;
      fillTransparency?: number | undefined;
      lineColor?: ElementModel['lineColor'];
      lineWidthPt?: ElementModel['lineWidthPt'];
      lineDash?: ElementModel['lineDash'];
      lineStartArrow?: boolean | undefined;
      lineEndArrow?: boolean | undefined;
      lineTransparency?: number | undefined;
      shadow?: ElementModel['shadow'];
      glow?: boolean | undefined;
      softEdgePt?: ElementModel['softEdgePt'];
      textColor?: string | undefined;
      fontSizePt?: number | undefined;
      estimatedMaxLines?: number | undefined;
      approximateCJKPerLine?: number | undefined;
      overflow: boolean;
      bold?: boolean | undefined;
      italic?: boolean | undefined;
      underline?: boolean | undefined;
      strike?: boolean | undefined;
      characterSpacingPt?: number | undefined;
      highlightColor?: string | undefined;
      align?: ElementModel['align'] | undefined;
      fontLatin?: string | undefined;
      fontEa?: string | undefined;
      textInsetsEmu?: { left: number; right: number; top: number; bottom: number } | undefined;
      textAnchor?: 'top' | 'center' | 'bottom' | undefined;
      autoFit?: 'none' | 'shrinkText' | 'resizeShape' | undefined;
      text: string;
      paragraphs: Array<{
        paragraphId: string;
        text: string;
        runs: Array<{
          startScalar: number;
          endScalar: number;
          baseline?: number | undefined;
          fontSizePt?: number | undefined;
          bold?: boolean | undefined;
          italic?: boolean | undefined;
          underline?: boolean | undefined;
          strike?: boolean | undefined;
          characterSpacingPt?: number | undefined;
          highlightColor?: string | undefined;
          color?: string | undefined;
          latin?: string | undefined;
          ea?: string | undefined;
        }>;
        align?: 'left' | 'center' | 'right' | 'justify' | 'distribute' | undefined;
        lineSpacing?: number | undefined;
        spaceBeforePt?: number | undefined;
        spaceAfterPt?: number | undefined;
        indentLevel?: number | undefined;
        bullet?: 'none' | 'char' | 'number' | undefined;
        bulletChar?: string | undefined;
        bulletColor?: string | undefined;
        bulletNumberType?: string | undefined;
      }>;
      tableGeometry?:
        | {
            headerRows: number;
            totalRows: number;
            rowHeights: number[];
            columnWidths: number[];
          }
        | undefined;
      tableStyle?:
        | {
            styleId?: string | undefined;
            firstRow: boolean;
            lastRow: boolean;
            firstColumn: boolean;
            lastColumn: boolean;
            bandColumn: boolean;
            bandRow: boolean;
          }
        | undefined;
      rowCount?: number | undefined;
      columnCount?: number | undefined;
      cells?:
        | Array<{
            row: number;
            column: number;
            text: string;
            editable: boolean;
            fontSizePt?: number | undefined;
            fillColor?: string | undefined;
            anchor?: 'top' | 'center' | 'bottom' | undefined;
          }>
        | undefined;
      chart?:
        | {
            kind: string;
            title?: string | undefined;
            showLegend?: boolean | undefined;
            categories: string[];
            series: Array<{ name: string; values: number[]; color: string }>;
          }
        | undefined;
    }>;
  }>;
  capabilities: ReturnType<typeof g0Capabilities>;
  unsupportedFeatures: string[];
  /** Digests of theme, master, layout and table-style parts. Body slides are not included. */
  styleParts: Record<string, string>;
  tableStyles?: Array<{ styleId: string; name: string; note?: string }>;
  /** Built-in chart style index read from the theme name. */
  chartStyle?: number;
}

export interface EditCandidate {
  output: Uint8Array;
  outputDigest: string;
  model: DocumentModel;
  inverse: DocumentCommand[];
  impact: ImpactReport;
  allocatedIds: Record<string, string>;
  certificate: FidelityCertificate;
  shortcutReceipts: Array<{
    type: 'replaceAllText';
    matches: number;
    slideIds: string[];
    elementIds: string[];
  }>;
}

function joinPart(base: string, target: string): string {
  if (target.startsWith('/')) {
    return target.replace(/^\/+/, '');
  }
  const dir = base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '';
  const parts = `${dir}${target}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function relsPath(partName: string): string {
  const slash = partName.lastIndexOf('/');
  if (slash === -1) {
    return `_rels/${partName}.rels`;
  }
  return `${partName.slice(0, slash)}/_rels/${partName.slice(slash + 1)}.rels`;
}

function readRelationships(bytes: Uint8Array): Array<{ id: string; type: string; target: string }> {
  const root = parseXml(bytes);
  return elementsByNs(root, NS.packageRelationships, 'Relationship').map((item) => ({
    id: attr(item, 'Id') ?? '',
    type: attr(item, 'Type') ?? '',
    target: attr(item, 'Target') ?? ''
  }));
}

/** The element's external hyperlink target, resolved from its a:hlinkClick r:id. */
function hyperlinkOf(parts: Map<string, Uint8Array>, element: ElementModel): string | undefined {
  const cNvPr = elementsByNs(nativeElement(parts, element), NS.presentation, 'cNvPr')[0];
  const link = cNvPr && directChildren(cNvPr, NS.drawing, 'hlinkClick')[0];
  const rid = link && attr(link, 'id', NS.relationships);
  if (!rid) return undefined;
  const rels = parts.get(relsPath(element.partName));
  return rels ? readRelationships(rels).find((rel) => rel.id === rid)?.target : undefined;
}

/** A picture's a:srcRect crop as percent insets, when it has a non-zero crop. */
function pictureCropOf(
  parts: Map<string, Uint8Array>,
  element: ElementModel
): { left: number; top: number; right: number; bottom: number } | undefined {
  if (element.kind !== 'picture') return undefined;
  const blipFill = elementsByNs(nativeElement(parts, element), NS.presentation, 'blipFill')[0];
  const src = blipFill && directChildren(blipFill, NS.drawing, 'srcRect')[0];
  if (!src) return undefined;
  const units = (name: string) => Math.round(Number(attr(src, name) ?? 0) / 1000);
  const crop = {
    left: units('l'),
    top: units('t'),
    right: units('r'),
    bottom: units('b')
  };
  return crop.left || crop.top || crop.right || crop.bottom ? crop : undefined;
}

/** A shape's text column count from a:bodyPr@numCol, when it flows into >1 column. */
function textColumnsOf(parts: Map<string, Uint8Array>, element: ElementModel): number | undefined {
  if (element.kind !== 'shape') return undefined;
  const body = elementsByNs(nativeElement(parts, element), NS.presentation, 'txBody')[0];
  const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
  const count = bodyPr ? Number(attr(bodyPr, 'numCol') ?? 1) : 1;
  return Number.isFinite(count) && count > 1 ? count : undefined;
}

/** A shape's text direction from a:bodyPr@vert, when it is not the default horz. */
function textDirectionOf(
  parts: Map<string, Uint8Array>,
  element: ElementModel
): 'vert' | 'vert270' | 'eaVert' | undefined {
  if (element.kind !== 'shape') return undefined;
  const body = elementsByNs(nativeElement(parts, element), NS.presentation, 'txBody')[0];
  const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
  const vert = bodyPr && attr(bodyPr, 'vert');
  return vert === 'vert' || vert === 'vert270' || vert === 'eaVert' ? vert : undefined;
}

/** A shape's a:prstGeom@prst, when it has a preset geometry (not custGeom). */
function shapePresetOf(parts: Map<string, Uint8Array>, element: ElementModel): string | undefined {
  if (element.kind !== 'shape') return undefined;
  const spPr = directChildren(nativeElement(parts, element), NS.presentation, 'spPr')[0];
  const geom = spPr && directChildren(spPr, NS.drawing, 'prstGeom')[0];
  const preset = geom && attr(geom, 'prst');
  return preset || undefined;
}

function loadParts(opened: { zip: ParsedZip; host: KernelHost }): Map<string, Uint8Array> {
  const parts = new Map<string, Uint8Array>();
  for (const entry of opened.zip.entries) {
    parts.set(entry.name, readPartBytes(entry, opened.host));
  }
  return parts;
}

export function openDocument(sourceBlob: Uint8Array, host: KernelHost): OpenedDocument {
  const zip = parseZip(sourceBlob);
  const parts = loadParts({ zip, host });
  const sourceDigest = host.sha256(sourceBlob);
  return {
    sourceBlob,
    sourceDigest,
    zip,
    parts,
    host,
    model: projectDocument(parts, host, sourceDigest)
  };
}

function layoutXmlForSlide(
  parts: Map<string, Uint8Array>,
  slidePart: string
): XmlElement | undefined {
  const relBytes = parts.get(relsPath(slidePart));
  if (!relBytes) return undefined;
  const layout = readRelationships(relBytes).find((item) => item.type.endsWith('/slideLayout'));
  if (!layout) return undefined;
  const bytes = parts.get(joinPart(slidePart, layout.target));
  return bytes ? parseXml(bytes) : undefined;
}

function layoutNameForSlide(parts: Map<string, Uint8Array>, slidePart: string): string | undefined {
  const layout = layoutXmlForSlide(parts, slidePart);
  const canvas = layout && elementsByNs(layout, NS.presentation, 'cSld')[0];
  const name = canvas ? attr(canvas, 'name') : undefined;
  return name || undefined;
}

function packageLayoutNames(parts: Map<string, Uint8Array>): string[] {
  return [...parts.keys()]
    .filter((name) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name))
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }))
    .flatMap((part) => {
      const bytes = parts.get(part);
      if (!bytes) return [];
      const canvas = elementsByNs(parseXml(bytes), NS.presentation, 'cSld')[0];
      const name = canvas ? attr(canvas, 'name') : undefined;
      return name ? [name] : [];
    });
}

function projectDocument(
  parts: Map<string, Uint8Array>,
  host: KernelHost,
  sourceDigest: string
): DocumentModel {
  const packageRels = parts.get(PACKAGE_RELS);
  if (!packageRels) {
    throw new OfficeError('packageInvalid', 'Package relationships are missing.');
  }
  const office = readRelationships(packageRels).find((item) => item.type === OFFICE_DOCUMENT);
  if (!office) {
    throw new OfficeError('packageInvalid', 'Package has no officeDocument relationship.');
  }
  const presentationName = joinPart('', office.target);
  const presentationBytes = parts.get(presentationName);
  if (!presentationBytes) {
    throw new OfficeError('packageInvalid', `Missing presentation part ${presentationName}.`);
  }
  const presentation = parseXml(presentationBytes);
  const presentationRels = parts.get(relsPath(presentationName));
  if (!presentationRels) {
    throw new OfficeError('packageInvalid', 'Presentation relationships are missing.');
  }
  const rels = readRelationships(presentationRels);
  const sldSz = elementsByNs(presentation, NS.presentation, 'sldSz')[0];
  const themeScheme = themeSchemeForParts(parts);
  const inheritedBackground = inheritedMasterBackground(parts, themeScheme);
  const slides: DocumentModel['slides'] = [];
  elementsByNs(presentation, NS.presentation, 'sldId').forEach((item, index) => {
    const rId = attr(item, 'id', NS.relationships) ?? attr(item, 'id') ?? '';
    const rel = rels.find((candidate) => candidate.id === rId && candidate.type === SLIDE_REL);
    if (!rel) {
      throw new OfficeError('packageInvalid', `Slide relationship ${rId} is missing.`);
    }
    const partName = joinPart(presentationName, rel.target);
    const slideBytes = parts.get(partName);
    if (!slideBytes) {
      throw new OfficeError('packageInvalid', `Missing slide part ${partName}.`);
    }
    slides.push(
      projectSlide(
        host,
        partName,
        parseXml(slideBytes),
        sourceDigest,
        index,
        attr(item, 'id') ?? String(256 + index),
        themeScheme,
        inheritedBackground,
        layoutXmlForSlide(parts, partName)
      )
    );
  });
  const known = new Set([
    CONTENT_TYPES,
    PACKAGE_RELS,
    presentationName,
    relsPath(presentationName),
    ...slides.map((item) => item.partName)
  ]);
  const unknownParts = [...parts.keys()].filter(
    (name) => !known.has(name) && !name.endsWith('.rels')
  );
  return {
    pageWidthEmu: Number.parseInt(attr(sldSz ?? presentation, 'cx') ?? '9144000', 10),
    pageHeightEmu: Number.parseInt(attr(sldSz ?? presentation, 'cy') ?? '5143500', 10),
    slides,
    unknownParts
  };
}

function borderOn(scope: XmlElement | undefined, edge: string): boolean {
  if (!scope) return false;
  const node = directChildren(scope, NS.drawing, edge)[0];
  if (!node) return false;
  return (
    elementsByNs(node, NS.drawing, 'solidFill').length > 0 &&
    elementsByNs(node, NS.drawing, 'noFill').length === 0
  );
}

function areaFill(scope: XmlElement | undefined): boolean {
  const style = scope ? directChildren(scope, NS.drawing, 'tcStyle')[0] : undefined;
  if (!style) return false;
  return directChildren(style, NS.drawing, 'fill').some(
    (fill) => elementsByNs(fill, NS.drawing, 'solidFill').length > 0
  );
}

function presentationTableStyles(
  parts: Map<string, Uint8Array>
): Array<{ styleId: string; name: string; note?: string }> {
  const bytes = parts.get('ppt/tableStyles.xml');
  if (!bytes) return [];
  return elementsByNs(parseXml(bytes), NS.drawing, 'tblStyle')
    .slice(0, 8)
    .flatMap((style) => {
      const styleId = attr(style, 'styleId') ?? '';
      const name = attr(style, 'styleName') || styleId;
      if (styleId === '' && name === '') return [];
      const borders = elementsByNs(style, NS.drawing, 'wholeTbl')
        .flatMap((item) => elementsByNs(item, NS.drawing, 'tcBdr'))
        .at(0);
      const on = (edge: string) => borderOn(borders, edge);
      const outer = (['top', 'left', 'bottom', 'right'] as const).filter(on);
      const notes: string[] = [];
      if (outer.length === 4 && (on('insideH') || on('insideV'))) notes.push('全框线');
      else if (outer.length === 4) notes.push('外框');
      else if (on('top') && on('bottom') && outer.length === 2) notes.push('上下边线');
      else if (on('bottom') && outer.length === 1) notes.push('下边线');
      const first = elementsByNs(style, NS.drawing, 'firstRow')[0];
      if (areaFill(first)) notes.push('表头填充');
      const headerBorders = first ? elementsByNs(first, NS.drawing, 'tcBdr').at(0) : undefined;
      if (borderOn(headerBorders, 'bottom')) notes.push('表头下边线');
      const bold = first ? elementsByNs(first, NS.drawing, 'tcTxStyle')[0] : undefined;
      if (bold && attr(bold, 'b') === 'on' && !notes.some((item) => item.startsWith('表头')))
        notes.push('表头加粗');
      if (elementsByNs(style, NS.drawing, 'band1H').some(areaFill)) notes.push('隔行填色');
      const last = elementsByNs(style, NS.drawing, 'lastRow')[0];
      const lastBorders = last ? elementsByNs(last, NS.drawing, 'tcBdr').at(0) : undefined;
      if (borderOn(lastBorders, 'top')) notes.push('末行上边线');
      return [
        {
          styleId,
          name,
          ...(notes.length > 0 ? { note: notes.join(' ') } : {})
        }
      ];
    });
}

function presentationChartStyle(parts: Map<string, Uint8Array>): number | undefined {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/theme\/theme\d+\.xml$/.test(name)) continue;
    const themeName = attr(parseXml(bytes), 'name');
    if (themeName) return officeChartStyle(themeName);
  }
  return undefined;
}

export function inspectDocument(opened: OpenedDocument): InspectView {
  const tableStyles = presentationTableStyles(opened.parts);
  const chartStyle = presentationChartStyle(opened.parts);
  return {
    protocolVersion: PROTOCOL_VERSION,
    kernelVersion: KERNEL_VERSION,
    sourceDigest: opened.sourceDigest,
    pageWidthEmu: opened.model.pageWidthEmu,
    pageHeightEmu: opened.model.pageHeightEmu,
    theme: inspectThemeOfParts(opened.parts),
    masterBackground: inheritedMasterBackground(opened.parts, themeSchemeForParts(opened.parts)),
    layouts: packageLayoutNames(opened.parts),
    slides: opened.model.slides.map((slide) => {
      const elements = slide.elements.map((element) => {
        const table = inspectTable(opened.parts, element);
        const cells = table?.cells;
        const chart = chartData(opened.parts, element);
        const occupancyParagraphs = element.paragraphs.length
          ? element.paragraphs
          : element.text.trim()
            ? [{ text: element.text }]
            : [];
        const capacity = occupancyParagraphs.length
          ? textOccupancy(element, occupancyParagraphs)
          : undefined;
        const hyperlink = hyperlinkOf(opened.parts, element);
        const crop = pictureCropOf(opened.parts, element);
        const textColumns = textColumnsOf(opened.parts, element);
        const textDirection = textDirectionOf(opened.parts, element);
        const lum = pictureLumOf(opened.parts, element);
        const shapePreset = shapePresetOf(opened.parts, element);
        const transparency = pictureTransparencyOf(opened.parts, element);
        const grayscale = pictureGrayscaleOf(opened.parts, element);
        return {
          elementId: element.elementId,
          kind: chart ? ('chart' as const) : cells ? ('table' as const) : element.kind,
          name: element.name,
          ...(hyperlink ? { hyperlink } : {}),
          ...(crop ? { crop } : {}),
          ...(textColumns ? { textColumns } : {}),
          ...(textDirection ? { textDirection } : {}),
          capability: chart ? ('editableVerified' as const) : element.capability,
          xEmu: element.xEmu,
          yEmu: element.yEmu,
          cxEmu: element.cxEmu,
          cyEmu: element.cyEmu,
          parentId: element.parentId,
          transformEditable: element.transformEditable,
          rotationDeg: element.rotationDeg,
          flipH: element.flipH,
          flipV: element.flipV,
          ...(lum ? { lum } : {}),
          ...(shapePreset ? { shapePreset } : {}),
          ...(transparency !== undefined ? { transparency } : {}),
          ...(grayscale ? { grayscale } : {}),
          fillColor: element.fillColor,
          fillTransparency: element.fillTransparency,
          lineColor: element.lineColor,
          lineWidthPt: element.lineWidthPt,
          lineDash: element.lineDash,
          lineStartArrow: element.lineStartArrow,
          lineEndArrow: element.lineEndArrow,
          lineTransparency: element.lineTransparency,
          shadow: element.shadow,
          glow: element.glow,
          softEdgePt: element.softEdgePt,
          textColor: element.textColor,
          fontSizePt: element.fontSize ? (element.fontSize * 3) / 4 : undefined,
          estimatedMaxLines: capacity?.estimatedMaxLines,
          approximateCJKPerLine: capacity?.approximateCJKPerLine,
          overflow: Boolean(
            capacity &&
            capacity.estimatedMaxLines > 0 &&
            capacity.estimatedLines > capacity.estimatedMaxLines
          ),
          bold: element.bold,
          italic: element.italic,
          underline: element.underline,
          strike: element.strike,
          characterSpacingPt: element.characterSpacingPt,
          highlightColor: element.highlightColor,
          align: element.align,
          fontLatin: element.fontLatin,
          fontEa: element.fontEa,
          textInsetsEmu: element.textInsetsEmu,
          textAnchor: element.textAnchor,
          autoFit: element.autoFit,
          text: element.text,
          paragraphs: element.paragraphs.map((paragraph) => ({
            paragraphId: paragraph.paragraphId,
            text: paragraph.text,
            runs: paragraph.runs.map((run) => ({
              startScalar: run.startScalar,
              endScalar: run.endScalar,
              ...(run.characterSpacingPt !== undefined || element.characterSpacingPt !== undefined
                ? { characterSpacingPt: run.characterSpacingPt ?? 0 }
                : {}),
              ...(run.highlightColor !== undefined || element.highlightColor !== undefined
                ? { highlightColor: run.highlightColor ?? 'transparent' }
                : {}),
              ...(run.baseline !== undefined ? { baseline: run.baseline } : {}),
              ...(run.fontSizePt !== undefined &&
              run.fontSizePt !== (element.fontSize ? (element.fontSize * 3) / 4 : undefined)
                ? { fontSizePt: run.fontSizePt }
                : {}),
              ...(run.bold !== undefined && run.bold !== element.bold ? { bold: run.bold } : {}),
              ...(run.italic !== undefined && run.italic !== element.italic
                ? { italic: run.italic }
                : {}),
              ...(run.underline !== undefined && run.underline !== element.underline
                ? { underline: run.underline }
                : {}),
              ...(run.strike !== undefined && run.strike !== element.strike
                ? { strike: run.strike }
                : {}),
              ...(run.color !== undefined && run.color !== element.textColor
                ? { color: run.color }
                : {}),
              ...(run.latin !== undefined && run.latin !== element.fontLatin
                ? { latin: run.latin }
                : {}),
              ...(run.ea !== undefined && run.ea !== element.fontEa ? { ea: run.ea } : {})
            })),
            ...(paragraph.align ? { align: paragraph.align } : {}),
            ...(paragraph.lineSpacing !== undefined ? { lineSpacing: paragraph.lineSpacing } : {}),
            ...(paragraph.spaceBeforePt !== undefined
              ? { spaceBeforePt: paragraph.spaceBeforePt }
              : {}),
            ...(paragraph.spaceAfterPt !== undefined
              ? { spaceAfterPt: paragraph.spaceAfterPt }
              : {}),
            ...(paragraph.indentLevel !== undefined ? { indentLevel: paragraph.indentLevel } : {}),
            ...(paragraph.bullet ? { bullet: paragraph.bullet } : {}),
            ...(paragraph.bulletChar ? { bulletChar: paragraph.bulletChar } : {}),
            ...(paragraph.bulletColor ? { bulletColor: paragraph.bulletColor } : {}),
            ...(paragraph.bulletNumberType ? { bulletNumberType: paragraph.bulletNumberType } : {})
          })),
          cells,
          tableGeometry: table?.geometry,
          tableStyle: table?.tableStyle,
          rowCount: cells ? Math.max(0, ...cells.map((cell) => cell.row + 1)) : undefined,
          columnCount: cells ? Math.max(0, ...cells.map((cell) => cell.column + 1)) : undefined,
          chart
        };
      });
      return {
        slideId: slide.slideId,
        partName: slide.partName,
        orderKey: slide.orderKey,
        ...(slide.hidden ? { hidden: true } : {}),
        ...(slide.backgroundColor ? { backgroundColor: slide.backgroundColor } : {}),
        ...(slide.transition ? { transition: slide.transition } : {}),
        notes: inspectNotes(opened.parts, slide.partName),
        footer: inspectFooter(opened.parts, slide.partName),
        ...(inspectSlideNumber(opened.parts, slide.partName) ? { slideNumber: true } : {}),
        layout: layoutNameForSlide(opened.parts, slide.partName),
        empty: !elements.some(
          (element) => /^(title|body)\b|标题|正文/i.test(element.name) && element.text.trim() !== ''
        ),
        elements
      };
    }),
    capabilities: g0Capabilities(),
    unsupportedFeatures: ['master.structure.edit'],
    styleParts: templateStyleDigests(opened.parts, (data) => opened.host.sha256(data)),
    ...(tableStyles.length > 0 ? { tableStyles } : {}),
    ...(chartStyle !== undefined ? { chartStyle } : {})
  };
}

/** A picture's a:blip/a:lum brightness and contrast as percent offsets, when
 *  the image carries a non-zero adjustment. */
function pictureLumOf(
  parts: Map<string, Uint8Array>,
  element: ElementModel
): { brightness: number; contrast: number } | undefined {
  if (element.kind !== 'picture') return undefined;
  const blip = elementsByNs(nativeElement(parts, element), NS.drawing, 'blip')[0];
  const lum = blip && directChildren(blip, NS.drawing, 'lum')[0];
  if (!lum) return undefined;
  const units = (name: string) => Math.round(Number(attr(lum, name) ?? 0) / 1000);
  const brightness = units('bright'),
    contrast = units('contrast');
  return brightness || contrast ? { brightness, contrast } : undefined;
}

/** A picture's a:blip/a:alphaModFix transparency as a percent, when the image is
 *  faded. amt is the remaining opacity, so 75000 reads as 25% transparent. */
function pictureTransparencyOf(
  parts: Map<string, Uint8Array>,
  element: ElementModel
): number | undefined {
  if (element.kind !== 'picture') return undefined;
  const blip = elementsByNs(nativeElement(parts, element), NS.drawing, 'blip')[0];
  const alpha = blip && directChildren(blip, NS.drawing, 'alphaModFix')[0];
  if (!alpha) return undefined;
  const amt = Number(attr(alpha, 'amt') ?? 100000);
  const transparency = Math.round((100000 - amt) / 1000);
  return transparency > 0 ? transparency : undefined;
}

/** Whether a picture carries a:blip/a:grayscl. */
function pictureGrayscaleOf(parts: Map<string, Uint8Array>, element: ElementModel): boolean {
  if (element.kind !== 'picture') return false;
  const blip = elementsByNs(nativeElement(parts, element), NS.drawing, 'blip')[0];
  return Boolean(blip && directChildren(blip, NS.drawing, 'grayscl')[0]);
}

function inspectNotes(parts: Map<string, Uint8Array>, slidePart: string): string | undefined {
  const name = notesPart(parts, slidePart),
    bytes = name && parts.get(name);
  if (!bytes) return undefined;
  const shape = elementsByNs(parseXml(bytes), NS.presentation, 'sp').find((item) =>
    elementsByNs(item, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'body')
  );
  const body = shape && directChildren(shape, NS.presentation, 'txBody')[0];
  return body ? directChildren(body, NS.drawing, 'p').map(nativeText).join('\n') : undefined;
}

/** The slide's own footer text (a type="ftr" placeholder shape), if present. */
function inspectFooter(parts: Map<string, Uint8Array>, slidePart: string): string | undefined {
  const bytes = parts.get(slidePart);
  if (!bytes) return undefined;
  const shape = elementsByNs(parseXml(bytes), NS.presentation, 'sp').find((item) =>
    elementsByNs(item, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'ftr')
  );
  const body = shape && directChildren(shape, NS.presentation, 'txBody')[0];
  return body ? directChildren(body, NS.drawing, 'p').map(nativeText).join('\n') : undefined;
}

/** True when the slide owns a slide-number placeholder (type "sldNum"). */
function inspectSlideNumber(parts: Map<string, Uint8Array>, slidePart: string): boolean {
  const bytes = parts.get(slidePart);
  if (!bytes) return false;
  return elementsByNs(parseXml(bytes), NS.presentation, 'sp').some((item) =>
    elementsByNs(item, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'sldNum')
  );
}

function inspectTable(parts: Map<string, Uint8Array>, element: ElementModel) {
  if (element.kind !== 'graphicFrame') return undefined;
  const table = elementsByNs(nativeElement(parts, element), NS.drawing, 'tbl')[0];
  if (!table) return undefined;
  const rows = directChildren(table, NS.drawing, 'tr');
  const grid = directChildren(table, NS.drawing, 'tblGrid')[0];
  const props = directChildren(table, NS.drawing, 'tblPr')[0];
  const on = (name: string): boolean =>
    Boolean(props && ['1', 'true'].includes(attr(props, name) ?? ''));
  const geometry = {
    headerRows: on('firstRow') ? 1 : 0,
    totalRows: on('lastRow') ? 1 : 0,
    rowHeights: rows.map((row) => Number(attr(row, 'h'))),
    columnWidths: grid
      ? directChildren(grid, NS.drawing, 'gridCol').map((col) => Number(attr(col, 'w')))
      : []
  };
  const styleId = props && directChildren(props, NS.drawing, 'tableStyleId')[0];
  const styleIdText = styleId
    ? styleId.children
        .filter((child) => child.kind === 'text')
        .map((child) => (child.kind === 'text' ? child.text : ''))
        .join('')
        .trim()
    : '';
  const tableStyle = {
    styleId: styleIdText || undefined,
    firstRow: on('firstRow'),
    lastRow: on('lastRow'),
    firstColumn: on('firstCol'),
    lastColumn: on('lastCol'),
    bandColumn: on('bandCol'),
    bandRow: on('bandRow')
  };
  const cellFill = (cell: XmlElement): string | undefined => {
    const props = directChildren(cell, NS.drawing, 'tcPr')[0];
    const fill = props && directChildren(props, NS.drawing, 'solidFill')[0];
    const srgb = fill && directChildren(fill, NS.drawing, 'srgbClr')[0];
    const hex = srgb && attr(srgb, 'val');
    return hex && /^[a-f0-9]{6}$/i.test(hex) ? `#${hex.toUpperCase()}` : undefined;
  };
  const cells = rows.flatMap((line, row) =>
    directChildren(line, NS.drawing, 'tc').map((cell, column) => ({
      row,
      column,
      text: elementsByNs(cell, NS.drawing, 'p').map(nativeText).join('\n'),
      fontSizePt:
        Number(
          elementsByNs(cell, NS.drawing, 'rPr')[0]?.attrs.find((a) => a.rawName === 'sz')?.value
        ) / 100 || undefined,
      ...(cellFill(cell) ? { fillColor: cellFill(cell) } : {}),
      ...(() => {
        const props = directChildren(cell, NS.drawing, 'tcPr')[0];
        const anchor = props && attr(props, 'anchor');
        return anchor === 'ctr'
          ? { anchor: 'center' as const }
          : anchor === 'b'
            ? { anchor: 'bottom' as const }
            : anchor === 't'
              ? { anchor: 'top' as const }
              : {};
      })(),
      editable:
        !['hMerge', 'vMerge'].some((name) => ['1', 'true'].includes(attr(cell, name) ?? '')) &&
        ['gridSpan', 'rowSpan'].every((name) => Number(attr(cell, name) ?? '1') === 1)
    }))
  );
  return { cells, geometry, tableStyle };
}

export function exportUnmodified(opened: OpenedDocument): Uint8Array {
  return opened.sourceBlob;
}

function emptySet(): ImpactReport {
  return {
    readSet: { objects: [], parts: [] },
    writeSet: { objects: [], parts: [] },
    impactSet: { objects: [], parts: [] }
  };
}

function add(set: ImpactReport['readSet'], objectId: string, partName: string): void {
  if (!set.objects.includes(objectId)) {
    set.objects.push(objectId);
  }
  if (!set.parts.includes(partName)) {
    set.parts.push(partName);
  }
}

function mergeList(left: string[], right: string[]): string[] {
  return [...new Set([...left, ...right])];
}

function mergeImpact(left: ImpactReport, right: ImpactReport): ImpactReport {
  return {
    readSet: {
      objects: mergeList(left.readSet.objects, right.readSet.objects),
      parts: mergeList(left.readSet.parts, right.readSet.parts)
    },
    writeSet: {
      objects: mergeList(left.writeSet.objects, right.writeSet.objects),
      parts: mergeList(left.writeSet.parts, right.writeSet.parts)
    },
    impactSet: {
      objects: mergeList(left.impactSet.objects, right.impactSet.objects),
      parts: mergeList(left.impactSet.parts, right.impactSet.parts)
    }
  };
}

function requireShape(element: ElementModel): void {
  if (element.kind !== 'shape' || element.capability !== 'editableVerified') {
    throw new OfficeError(
      'unsupportedFeature',
      `Element ${element.elementId} is not editable rich text.`,
      {
        kind: element.kind,
        capability: element.capability
      }
    );
  }
}

function findTxBody(root: XmlElement, element: ElementModel): XmlElement {
  const shapes = elementsByNs(root, NS.presentation, 'sp');
  const match = shapes.find((shape) => {
    const cNvPr = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
    return (
      (attr(cNvPr ?? shape, 'id') ?? '') === element.sourceId &&
      (attr(cNvPr ?? shape, 'name') ?? '') === element.name
    );
  });
  const txBody = match
    ? (directChildren(match, NS.presentation, 'txBody')[0] ??
      directChildren(match, NS.drawing, 'txBody')[0])
    : undefined;
  if (!txBody) {
    throw new OfficeError('targetMissing', `Text body for ${element.elementId} was not found.`);
  }
  return txBody;
}

function applySetTextBody(
  partBytes: Uint8Array,
  root: XmlElement,
  element: ElementModel,
  command: SetTextBodyCommand
): { bytes: Uint8Array; inverse: SetTextBodyCommand; impact: ImpactReport } {
  requireShape(element);
  const txBody = findTxBody(root, element);
  const paragraphs = directChildren(txBody, NS.drawing, 'p');
  const prefix = drawingPrefix(root);
  if (command.stylePolicy === 'preserveRuns' && command.expectedText !== element.text)
    throw new OfficeError(
      'textPreconditionFailed',
      'Text body does not match expectedText. Nothing was saved.'
    );
  const inheritStyle =
    command.stylePolicy === 'inheritFirstRun' ||
    (command.stylePolicy === undefined &&
      command.paragraphs.every((paragraph) =>
        paragraph.runs.every(
          (run) => run.lang === undefined && run.fontSizeHundredths === undefined
        )
      ));
  const replacement =
    command.stylePolicy === 'preserveRuns'
      ? preserveTextBodyRuns(
          partBytes,
          paragraphs,
          command.paragraphs
            .map((paragraph) => paragraph.runs.map((run) => run.text).join(''))
            .join('\n')
        )
      : inheritStyle && paragraphs.length
        ? command.paragraphs
            .map((item, index) => {
              const template = paragraphs[Math.min(index, paragraphs.length - 1)] ?? paragraphs[0]!;
              const pPr =
                directChildren(template, NS.drawing, 'pPr')[0] ??
                directChildren(paragraphs[0]!, NS.drawing, 'pPr')[0];
              const firstRun =
                elementsByNs(template, NS.drawing, 'r')[0] ??
                elementsByNs(paragraphs[0]!, NS.drawing, 'r')[0];
              const rPr = firstRun && directChildren(firstRun, NS.drawing, 'rPr')[0];
              const q = (name: string) => (prefix ? `${prefix}:${name}` : name);
              const pPrXml = pPr ? utf8Decode(partBytes.slice(pPr.start, pPr.end)) : '';
              const runProperties = (size: number | undefined) => {
                if (!rPr) return size === undefined ? '' : `<${q('rPr')} sz="${size}"/>`;
                const original = partBytes.subarray(rPr.start, rPr.end);
                if (size === undefined) return utf8Decode(original);
                const sz = rPr.attrs.find((a) => a.localName === 'sz' && !a.ns);
                const offset = rPr.start + 1 + utf8Encode(rPr.rawName).length;
                return utf8Decode(
                  applyBytePatches(original, [
                    {
                      start: (sz?.valueStart ?? offset) - rPr.start,
                      end: (sz?.valueEnd ?? offset) - rPr.start,
                      bytes: utf8Encode(sz ? String(size) : ` sz="${size}"`)
                    }
                  ])
                );
              };
              const runs = item.runs
                .map(
                  (run) =>
                    `<${q('r')}>${runProperties(run.fontSizeHundredths)}<${q('t')} xml:space="preserve">${escapeKeep(run.text)}</${q('t')}></${q('r')}>`
                )
                .join('');
              return `<${q('p')}>${pPrXml}${runs}</${q('p')}>`;
            })
            .join('')
        : command.paragraphs.map((item) => serializeParagraph(prefix, item.runs)).join('');
  const start = paragraphs[0]?.start ?? txBody.closeStart;
  const end = paragraphs[paragraphs.length - 1]?.end ?? txBody.closeStart;
  const impact = emptySet();
  add(impact.readSet, element.elementId, element.partName);
  add(impact.writeSet, element.elementId, element.partName);
  add(impact.impactSet, element.elementId, element.partName);
  return {
    bytes: applyBytePatches(partBytes, [{ start, end, bytes: utf8Encode(replacement) }]),
    inverse: {
      type: 'setTextBody',
      elementId: element.elementId,
      stylePolicy: command.stylePolicy,
      ...(command.stylePolicy === 'preserveRuns'
        ? {
            expectedText: command.paragraphs
              .map((paragraph) => paragraph.runs.map((run) => run.text).join(''))
              .join('\n')
          }
        : {}),
      paragraphs: element.paragraphs.map((paragraph) => ({
        runs: paragraph.runs.map((run) => ({ text: run.text }))
      })),
      // Undo must always restore the previous text, never trip the guard.
      ...(command.allowOverflow ? { allowOverflow: true } : {})
    },
    impact
  };
}

function resolveTextCommand(
  command: DocumentCommand,
  model: DocumentModel
): Exclude<DocumentCommand, ReplaceTextCommand> {
  if (command.type !== 'replaceText') return command;
  const { element } = findElement(model, command.elementId);
  requireShape(element);
  const paragraphs = command.paragraphId
    ? element.paragraphs.filter((item) => item.paragraphId === command.paragraphId)
    : element.paragraphs;
  if (!paragraphs.length)
    throw new OfficeError('targetMissing', 'The specified paragraph was not found.');
  let match: ReplaceTextRangeCommand | undefined;
  for (const paragraph of paragraphs) {
    let offset = 0;
    while (offset <= paragraph.text.length) {
      const index = paragraph.text.indexOf(command.expectedText, offset);
      if (index < 0) break;
      if (match)
        throw new OfficeError(
          'textPreconditionFailed',
          'Original text is ambiguous inside the selected object. Specify paragraphId or a longer unique expectedText. Nothing was saved.',
          { elementId: element.elementId, reason: 'ambiguousText' }
        );
      const startScalar = scalarCount(paragraph.text.slice(0, index));
      match = {
        type: 'replaceTextRange',
        elementId: element.elementId,
        paragraphId: paragraph.paragraphId,
        range: { startScalar, endScalar: startScalar + scalarCount(command.expectedText) },
        expectedText: command.expectedText,
        text: command.text,
        stylePolicy: 'inheritRangeStart',
        ...(command.allowOverflow ? { allowOverflow: true } : {})
      };
      // Include overlapping matches (e.g. aa inside aaa) in ambiguity checks.
      offset = index + 1;
    }
  }
  if (!match)
    throw new OfficeError(
      'textPreconditionFailed',
      'Original text is absent from the selected object or paragraph. Nothing was saved.',
      { elementId: element.elementId, reason: 'textAbsent' }
    );
  return match;
}

function planDeckReplaceAll(
  command: ReplaceAllTextCommand,
  model: DocumentModel
): {
  commands: ReplaceTextRangeCommand[];
  receipt: EditCandidate['shortcutReceipts'][number];
} {
  const search = searchDeckText(model, command.find, command.slideId, command.elementId, true);
  if (search.matchCount !== command.expectedMatches) {
    throw new OfficeError(
      'textPreconditionFailed',
      'The current deck does not have the expected number of exact matches. Nothing was saved.',
      {
        expectedMatches: command.expectedMatches,
        actualMatches: search.matchCount
      }
    );
  }
  const planned: ReplaceTextRangeCommand[] = [];
  const slideIds = new Set<string>();
  const elementIds = new Set<string>();
  // Reverse document order, including within each paragraph, so scalar offsets
  // computed against the original text stay valid as replacements are applied.
  for (const match of [...search.locations].reverse()) {
    if (!match.replaceable) {
      throw new OfficeError(
        'unsupportedFeature',
        'A match is not safely editable rich text. Nothing was saved.',
        { slideId: match.slideId, elementId: match.elementId, paragraphId: match.paragraphId }
      );
    }
    planned.push({
      type: 'replaceTextRange',
      elementId: match.elementId,
      paragraphId: match.paragraphId,
      range: { startScalar: match.startScalar, endScalar: match.endScalar },
      expectedText: command.find,
      text: command.replacement,
      stylePolicy: 'inheritRangeStart',
      ...(command.allowOverflow ? { allowOverflow: true } : {})
    });
    slideIds.add(match.slideId);
    elementIds.add(match.elementId);
  }
  return {
    commands: planned,
    receipt: {
      type: 'replaceAllText',
      matches: search.matchCount,
      slideIds: [...slideIds],
      elementIds: [...elementIds]
    }
  };
}

export interface DeckTextSearch {
  matchCount: number;
  locationsTruncated: boolean;
  locations: Array<{
    slideId: string;
    elementId: string;
    paragraphId: string;
    startScalar: number;
    endScalar: number;
    replaceable: boolean;
  }>;
}

export function searchDeckText(
  model: DocumentModel,
  find: string,
  slideId?: string,
  elementId?: string,
  allMatches = false
): DeckTextSearch {
  if (!find || [...find].length > 256 || /[\r\n]/u.test(find)) {
    throw new OfficeError(
      'operationInvalid',
      'Search text must be one non-empty paragraph fragment of at most 256 Unicode scalars.'
    );
  }
  const slides = slideId ? model.slides.filter((slide) => slide.slideId === slideId) : model.slides;
  if (!slides.length) throw new OfficeError('targetMissing', 'The selected slide was not found.');
  if (elementId) {
    const located = findElement(model, elementId);
    if (slideId && located.slide.slideId !== slideId)
      throw new OfficeError('targetMissing', 'The selected element is outside the selected slide.');
  }
  const result: DeckTextSearch = { matchCount: 0, locationsTruncated: false, locations: [] };
  let locationBytes = 0;
  const matchScalars = scalarCount(find);
  for (const slide of slides) {
    for (const element of slide.elements) {
      if (elementId && element.elementId !== elementId) continue;
      for (const paragraph of element.paragraphs) {
        let cursor = 0;
        while (cursor <= paragraph.text.length - find.length) {
          const index = paragraph.text.indexOf(find, cursor);
          if (index < 0) break;
          result.matchCount++;
          if (allMatches || result.locations.length < 100) {
            const startScalar = scalarCount(paragraph.text.slice(0, index));
            const endScalar = startScalar + matchScalars;
            let replaceable = element.kind === 'shape' && element.capability === 'editableVerified';
            if (replaceable) {
              try {
                assertGraphemeBoundary(paragraph.text, startScalar);
                assertGraphemeBoundary(paragraph.text, endScalar);
              } catch {
                replaceable = false;
              }
            }
            const location = {
              slideId: slide.slideId,
              elementId: element.elementId,
              paragraphId: paragraph.paragraphId,
              startScalar,
              endScalar,
              replaceable
            };
            locationBytes += utf8Encode(JSON.stringify(location)).length;
            if (allMatches && locationBytes > MAX_OFFICE_CONTROL_BYTES)
              throw new OfficeError(
                'operationInvalid',
                `全文替换定位数据为 ${locationBytes} 字节，超过本次控制消息预算 ${MAX_OFFICE_CONTROL_BYTES} 字节；请缩小替换范围，原文件未修改。`
              );
            result.locations.push(location);
          } else {
            result.locationsTruncated = true;
          }
          cursor = index + find.length;
        }
      }
    }
  }
  return result;
}

function applyReplaceTextRange(
  partBytes: Uint8Array,
  root: XmlElement,
  element: ElementModel,
  command: ReplaceTextRangeCommand
): {
  bytes: Uint8Array;
  inverse: ReplaceTextRangeCommand;
  impact: ImpactReport;
} {
  requireShape(element);
  if (command.stylePolicy !== 'inheritRangeStart') {
    throw new OfficeError('operationUnsupported', 'Only inheritRangeStart is implemented in G0.');
  }
  const paragraphIndex = command.paragraphId
    ? element.paragraphs.findIndex((item) => item.paragraphId === command.paragraphId)
    : 0;
  if (paragraphIndex < 0) {
    throw new OfficeError('targetMissing', 'The specified paragraphId was not found.');
  }
  const text = element.paragraphs[paragraphIndex]?.text ?? '';
  assertGraphemeBoundary(text, command.range.startScalar);
  assertGraphemeBoundary(text, command.range.endScalar);
  const actual = scalarSlice(text, command.range.startScalar, command.range.endScalar);
  if (actual !== command.expectedText) {
    throw new OfficeError(
      'textPreconditionFailed',
      'Text range does not match expectedText. Nothing was saved.',
      {
        elementId: element.elementId,
        paragraphId: element.paragraphs[paragraphIndex]?.paragraphId,
        expectedText: command.expectedText,
        actual
      }
    );
  }
  const txBody = findTxBody(root, element);
  const paragraph = directChildren(txBody, NS.drawing, 'p')[paragraphIndex];
  if (!paragraph) throw new OfficeError('targetMissing', 'Paragraph is missing.');
  const textNodes: XmlElement[] = [];
  const collectTextNodes = (node: XmlElement) => {
    for (const child of node.children) {
      if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
      if (child.localName === 'br' || child.localName === 't') textNodes.push(child);
      else collectTextNodes(child);
    }
  };
  collectTextNodes(paragraph);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let cursor = 0;
  let remaining = command.text;
  let started = false;
  if (
    !textNodes.length &&
    text === '' &&
    command.range.startScalar === 0 &&
    command.range.endScalar === 0
  ) {
    const prefix = paragraph.prefix;
    const q = (name: string) => (prefix ? `${prefix}:${name}` : name);
    const run = `<${q('r')}><${q('t')} xml:space="preserve">${escapeKeep(command.text)}</${q('t')}></${q('r')}>`;
    const opening = utf8Decode(partBytes.subarray(paragraph.start, paragraph.openEnd));
    if (opening.endsWith('/>')) {
      patches.push({
        start: paragraph.start,
        end: paragraph.end,
        bytes: utf8Encode(opening.slice(0, -2) + '>' + run + `</${paragraph.rawName}>`)
      });
    } else {
      // Keep paragraph properties and endParaRPr in their original order.
      const offset =
        directChildren(paragraph, NS.drawing, 'endParaRPr')[0]?.start ?? paragraph.closeStart;
      patches.push({ start: offset, end: offset, bytes: utf8Encode(run) });
    }
    started = true;
  }
  for (const node of textNodes) {
    if (node.localName === 'br') {
      const breakStart = cursor;
      cursor += 1;
      if (command.range.startScalar < cursor && command.range.endScalar > breakStart)
        throw new OfficeError(
          'unsupportedFeature',
          'Text edits cannot replace a native soft break.'
        );
      continue;
    }
    const nodeText = node.children
      .filter((child) => child.kind === 'text')
      .map((child) => (child.kind === 'text' ? child.text : ''))
      .join('');
    const nodeStart = cursor;
    const nodeEnd = cursor + scalarCount(nodeText);
    cursor = nodeEnd;
    const insertion = command.range.startScalar === command.range.endScalar;
    if (
      insertion
        ? started || command.range.startScalar < nodeStart || command.range.startScalar > nodeEnd
        : nodeEnd <= command.range.startScalar || nodeStart >= command.range.endScalar
    ) {
      continue;
    }
    const innerStart = node.openEnd;
    const innerEnd = node.closeStart;
    const keepPrefix =
      nodeStart < command.range.startScalar
        ? scalarSlice(nodeText, 0, command.range.startScalar - nodeStart)
        : '';
    const keepSuffix =
      nodeEnd > command.range.endScalar
        ? scalarSlice(nodeText, command.range.endScalar - nodeStart, scalarCount(nodeText))
        : '';
    if (!started) {
      const opening = utf8Decode(partBytes.subarray(node.start, node.openEnd));
      const replacement = escapeKeep(`${keepPrefix}${remaining}${keepSuffix}`);
      patches.push({
        start: opening.endsWith('/>') ? node.start : innerStart,
        end: opening.endsWith('/>') ? node.end : innerEnd,
        bytes: utf8Encode(
          opening.endsWith('/>')
            ? opening.slice(0, -2) + '>' + replacement + `</${node.rawName}>`
            : replacement
        )
      });
      remaining = '';
      started = true;
      continue;
    }
    patches.push({
      start: innerStart,
      end: innerEnd,
      bytes: utf8Encode(escapeKeep(keepSuffix))
    });
  }
  if (!started) {
    throw new OfficeError('textPreconditionFailed', 'Text range did not map onto any run.');
  }
  const impact = emptySet();
  add(impact.readSet, element.elementId, element.partName);
  add(impact.writeSet, element.elementId, element.partName);
  add(impact.impactSet, element.elementId, element.partName);
  return {
    bytes: applyBytePatches(partBytes, patches),
    inverse: {
      type: 'replaceTextRange',
      elementId: element.elementId,
      paragraphId: command.paragraphId,
      range: {
        startScalar: command.range.startScalar,
        endScalar: command.range.startScalar + scalarCount(command.text)
      },
      expectedText: command.text,
      text: command.expectedText,
      stylePolicy: command.stylePolicy,
      // Undo must always restore the previous text, never trip the guard.
      ...(command.allowOverflow ? { allowOverflow: true } : {})
    },
    impact
  };
}

function applySetSoftBreak(
  partBytes: Uint8Array,
  root: XmlElement,
  element: ElementModel,
  command: SetSoftBreakCommand
): { bytes: Uint8Array; inverse: SetSoftBreakCommand; impact: ImpactReport } {
  requireShape(element);
  const paragraphIndex = element.paragraphs.findIndex(
    (paragraph) => paragraph.paragraphId === command.paragraphId
  );
  const paragraphModel = element.paragraphs[paragraphIndex];
  if (!paragraphModel || paragraphModel.text !== command.expectedText)
    throw new OfficeError('textPreconditionFailed', 'Paragraph text does not match expectedText.');
  const paragraphNode = directChildren(findTxBody(root, element), NS.drawing, 'p')[paragraphIndex];
  if (!paragraphNode) throw new OfficeError('targetMissing', 'Paragraph is missing.');
  const raw = (node: XmlElement) => utf8Decode(partBytes.subarray(node.start, node.end));
  const textOfNode = (node: XmlElement) =>
    node.children.map((child) => (child.kind === 'text' ? child.text : '')).join('');
  let cursor = 0;
  let patch: { start: number; end: number; bytes: Uint8Array } | undefined;
  for (const child of paragraphNode.children) {
    if (child.kind !== 'element' || child.ns !== NS.drawing) continue;
    if (child.localName === 'br') {
      if (command.action === 'remove' && cursor === command.offset) {
        patch = { start: child.start, end: child.end, bytes: utf8Encode('') };
        break;
      }
      cursor++;
      continue;
    }
    if (child.localName !== 'r') continue;
    const textNodes = directChildren(child, NS.drawing, 't');
    const unsupportedRunChildren = child.children.some(
      (part) =>
        part.kind === 'element' && part.ns === NS.drawing && !['rPr', 't'].includes(part.localName)
    );
    if (command.action === 'insert' && unsupportedRunChildren)
      throw new OfficeError(
        'unsupportedFeature',
        'A soft break cannot be inserted into a compound native text run.'
      );
    const runText = textNodes.map(textOfNode).join('');
    const runEnd = cursor + scalarCount(runText);
    if (command.action === 'insert' && command.offset >= cursor && command.offset <= runEnd) {
      const localOffset = command.offset - cursor;
      const prefixText = scalarSlice(runText, 0, localOffset);
      const suffixText = scalarSlice(runText, localOffset, scalarCount(runText));
      const prefix = child.prefix ? `${child.prefix}:` : '';
      const properties = directChildren(child, NS.drawing, 'rPr')[0];
      const rPr = properties ? raw(properties) : '';
      const run = (value: string) =>
        value
          ? `<${prefix}r>${rPr}<${prefix}t xml:space="preserve">${escapeKeep(value)}</${prefix}t></${prefix}r>`
          : '';
      const breakXml = `<${prefix}br/>`;
      patch = {
        start: child.start,
        end: child.end,
        bytes: utf8Encode(run(prefixText) + breakXml + run(suffixText))
      };
      break;
    }
    cursor = runEnd;
  }
  if (!patch && command.action === 'insert' && command.offset === cursor) {
    const prefix = paragraphNode.prefix ? `${paragraphNode.prefix}:` : '';
    const endProperties = directChildren(paragraphNode, NS.drawing, 'endParaRPr')[0];
    patch = {
      start: endProperties?.start ?? paragraphNode.closeStart,
      end: endProperties?.start ?? paragraphNode.closeStart,
      bytes: utf8Encode(`<${prefix}br/>`)
    };
  }
  if (!patch) throw new OfficeError('textPreconditionFailed', 'Soft break position is absent.');
  const impact = emptySet();
  add(impact.readSet, element.elementId, element.partName);
  add(impact.writeSet, element.elementId, element.partName);
  add(impact.impactSet, element.elementId, element.partName);
  return {
    bytes: applyBytePatches(partBytes, [patch]),
    inverse: {
      ...command,
      action: command.action === 'insert' ? 'remove' : 'insert',
      expectedText:
        command.action === 'insert'
          ? scalarSlice(command.expectedText, 0, command.offset) +
            '\n' +
            scalarSlice(command.expectedText, command.offset, scalarCount(command.expectedText))
          : scalarSlice(command.expectedText, 0, command.offset) +
            scalarSlice(
              command.expectedText,
              command.offset + 1,
              scalarCount(command.expectedText)
            ),
      offset: command.action === 'insert' ? command.offset : command.offset
    },
    impact
  };
}

function escapeKeep(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function assertTextFits(
  element: ElementModel,
  command: SetTextBodyCommand | ReplaceTextRangeCommand
): void {
  const current = element.paragraphs;
  let proposed: Array<{ text: string; fontSizePt?: number | undefined }>;
  if (command.type === 'setTextBody') {
    proposed = command.paragraphs.map((paragraph, index) => ({
      text: paragraph.runs.map((run) => run.text).join(''),
      fontSizePt:
        paragraph.runs.reduce<number | undefined>((largest, run) => {
          const size =
            run.fontSizeHundredths === undefined ? undefined : run.fontSizeHundredths / 100;
          return size === undefined ? largest : Math.max(largest ?? 0, size);
        }, undefined) ??
        (command.stylePolicy === 'inheritFirstRun'
          ? element.paragraphs[Math.min(index, element.paragraphs.length - 1)]?.fontSizePt
          : undefined),
      // The command carries no spacing; the rebuilt paragraphs inherit the
      // pPr of the native paragraph at the same index (clamped to the last),
      // exactly like preserveRuns clones paragraph properties.
      lineSpacing: element.paragraphs[Math.min(index, element.paragraphs.length - 1)]?.lineSpacing
    }));
  } else {
    proposed = element.paragraphs.map(({ text, fontSizePt, lineSpacing }) => ({
      text,
      fontSizePt,
      lineSpacing
    }));
    const index = command.paragraphId
      ? element.paragraphs.findIndex((paragraph) => paragraph.paragraphId === command.paragraphId)
      : 0;
    const original = element.paragraphs[index]?.text ?? '';
    if (index >= 0)
      proposed[index] = {
        fontSizePt: element.paragraphs[index]?.fontSizePt,
        text:
          scalarSlice(original, 0, command.range.startScalar) +
          command.text +
          scalarSlice(original, command.range.endScalar, scalarCount(original))
      };
  }
  const before = textOccupancy(element, current);
  const after = textOccupancy(element, proposed);
  // Existing imported decks may already contain deliberately cropped text.
  // Permit edits that improve that state; reject only a newly introduced or
  // materially worsened overflow before any package bytes are changed.
  if (after.ratio > 1.02 && after.ratio > before.ratio + 0.04) {
    throw new OfficeError(
      'operationInvalid',
      `文字内容超出当前文本框：对象 ${element.elementId} 的新文字约 ${after.estimatedLines} 行，原字号下约容纳 ${after.estimatedMaxLines} 行，每行约 ${after.approximateCJKPerLine} 个汉字。保持版式时须缩短这个对象的文字、减少换行；不要修改其他对象来重试。只有用户允许改变版面时才可放大文本框或拆页。本次修改未写入文档。`,
      {
        elementId: element.elementId,
        estimatedHeightPt: Math.round(after.estimatedHeightPt),
        availableHeightPt: Math.round(after.availableHeightPt),
        estimatedLines: after.estimatedLines,
        estimatedMaxLines: after.estimatedMaxLines,
        approximateCJKPerLine: after.approximateCJKPerLine,
        recommendation: 'shortenTextWithinExistingBounds'
      }
    );
  }
}

export function applyCommands(
  opened: OpenedDocument,
  requested: DocumentCommand[],
  host: KernelHost,
  options: { singleSlide?: boolean } = {}
): EditCandidate {
  const commands = standardizeCommands(coerceCommands(requested), options.singleSlide);
  validateCommands(commands);
  const parts = new Map(opened.parts);
  const inverse: DocumentCommand[] = [];
  let impact = emptySet();
  const allocatedIds: Record<string, string> = {};
  const shortcutReceipts: EditCandidate['shortcutReceipts'] = [];
  let model = opened.model;
  const pending = [...commands];
  for (let index = 0; index < pending.length; index++) {
    const raw = pending[index]!;
    if (raw.type === 'replaceAllText') {
      const planned = planDeckReplaceAll(resolveAllocated(raw, allocatedIds), model);
      shortcutReceipts.push(planned.receipt);
      pending.splice(index, 1, ...planned.commands);
      index--;
      continue;
    }
    const command = resolveTextCommand(resolveAllocated(raw, allocatedIds), model);
    const beforeModel = model;
    const beforePartMap = new Map(parts);
    let commandInverses: DocumentCommand[] | undefined;
    if (
      command.type === 'setTextBody' ||
      command.type === 'replaceTextRange' ||
      command.type === 'setSoftBreak'
    ) {
      const { element } = findElement(model, command.elementId);
      // PowerPoint displays overflowing text, so an interactive editor edit
      // may exceed the box (allowOverflow). Agent edits keep the guard.
      if (
        (command.type === 'setTextBody' || command.type === 'replaceTextRange') &&
        !command.allowOverflow
      )
        assertTextFits(element, command);
      const current = parts.get(element.partName);
      if (!current) {
        throw new OfficeError('targetMissing', `Part ${element.partName} is missing.`);
      }
      const root = parseXml(current);
      const applied =
        command.type === 'setTextBody'
          ? applySetTextBody(current, root, element, command)
          : command.type === 'setSoftBreak'
            ? applySetSoftBreak(current, root, element, command)
            : applyReplaceTextRange(current, root, element, command);
      parts.set(element.partName, applied.bytes);
      inverse.push(applied.inverse);
      impact = mergeImpact(impact, applied.impact);
      model = projectDocument(parts, host, opened.sourceDigest);
      if (assertF2(model, [command], allocatedIds, parts, beforeModel) !== 'pass')
        throw new OfficeError('fidelityViolation', 'Text postcondition failed.');
      continue;
    }
    const beforeParts = new Set(model.slides.map((slide) => slide.partName));
    if (command.type === 'insertSlide') {
      applyInsertSlide(parts, model, command);
    } else if (command.type === 'duplicateSlide') {
      const source = model.slides.find((slide) => slide.slideId === command.sourceSlideId);
      if (!source)
        throw new OfficeError('targetMissing', `Slide ${command.sourceSlideId} is missing.`);
      for (const elementId of [command.titleElementId, command.bodyElementId]) {
        if (elementId && !source.elements.some((element) => element.elementId === elementId)) {
          throw new OfficeError(
            'targetMissing',
            `Template element ${elementId} is not on source slide ${command.sourceSlideId}.`
          );
        }
      }
      applyDuplicateSlide(parts, model, command);
    } else if (command.type === 'moveSlide') {
      applyMoveSlide(parts, model, command);
    } else if (command.type === 'deleteSlide') {
      applyDeleteSlide(parts, model, command);
    } else if (command.type === 'setNotes') {
      applySetNotes(parts, model, command);
    } else if (command.type === 'insertImage') {
      applyInsertImage(parts, model, command, host);
    } else if (command.type === 'insertChart') {
      applyInsertChart(parts, model, command);
    } else if (command.type === 'setChartData') {
      applySetChartData(parts, model, command);
    } else if (command.type === 'setTransform') {
      applySetTransform(parts, model, command);
    } else if (command.type === 'setPictureLum') {
      applySetPictureLum(parts, model, command);
    } else if (command.type === 'setShapePreset') {
      applySetShapePreset(parts, model, command);
    } else if (command.type === 'setPictureTransparency') {
      applySetPictureTransparency(parts, model, command);
    } else if (command.type === 'setPictureGrayscale') {
      applySetPictureGrayscale(parts, model, command);
    } else if (command.type === 'duplicateElement') {
      applyDuplicateElement(parts, model, command);
    } else if (command.type === 'insertTableRow' || command.type === 'deleteTableRow') {
      applyTableRow(parts, model, command);
      // A removed row can have arbitrary OOXML styling. Restore it from the saved
      // document revision, just as for deleted shapes; never replay a destructive command.
      commandInverses =
        command.type === 'insertTableRow'
          ? [{ type: 'deleteTableRow', elementId: command.elementId, row: command.row + 1 }]
          : [];
    } else if (command.type === 'insertTableColumn' || command.type === 'deleteTableColumn') {
      applyTableColumn(parts, model, command);
      // A removed column can have arbitrary OOXML styling. Restore it from the
      // saved revision, never replay a destructive command.
      commandInverses =
        command.type === 'insertTableColumn'
          ? [
              {
                type: 'deleteTableColumn',
                elementId: command.elementId,
                column: command.column + 1
              }
            ]
          : [];
    } else if (command.type === 'setTableCell') {
      applySetTableCell(parts, model, command);
    } else if (command.type === 'setTableColumnWidth') {
      applySetTableColumnWidth(parts, model, command);
    } else if (command.type === 'setTableRowHeight') {
      applySetTableRowHeight(parts, model, command);
    } else if (command.type === 'setTableCellFill') {
      applySetTableCellFill(parts, model, command);
    } else if (command.type === 'setTableStyle') {
      applySetTableStyle(parts, model, command);
    } else if (command.type === 'setTableCellAnchor') {
      applySetTableCellAnchor(parts, model, command);
    } else if (command.type === 'setElementStyle') {
      applySetElementStyle(parts, model, command);
    } else if (command.type === 'setElementHyperlink') {
      applySetElementHyperlink(parts, model, command);
    } else if (command.type === 'setPictureCrop') {
      applySetPictureCrop(parts, model, command);
    } else if (command.type === 'setTextColumns') {
      applySetTextColumns(parts, model, command);
    } else if (command.type === 'setTextDirection') {
      applySetTextDirection(parts, model, command);
    } else if (command.type === 'setTextRangeStyle') {
      commandInverses = applySetTextRangeStyle(parts, model, command);
    } else if (command.type === 'setParagraphProps') {
      applySetParagraphProps(parts, model, command);
    } else if (command.type === 'insertTable') {
      applyInsertTable(parts, model, command);
    } else if (command.type === 'applyTheme') {
      applyTheme(parts, command);
    } else if (command.type === 'setThemeColors') {
      applyThemeColors(parts, command);
    } else if (command.type === 'setThemeFonts') {
      applyThemeFonts(parts, command);
    } else if (command.type === 'setMasterBackground') {
      applyMasterBackground(parts, command);
    } else if (command.type === 'setSlideSize') {
      applySlideSize(parts, command);
    } else if (command.type === 'setSlideHidden') {
      applySetSlideHidden(parts, model, command);
    } else if (command.type === 'setSlideBackground') {
      applySetSlideBackground(parts, model, command);
    } else if (command.type === 'setSlideFooter') {
      applySetSlideFooter(parts, model, command);
    } else if (command.type === 'setSlideNumber') {
      applySetSlideNumber(parts, model, command);
    } else if (command.type === 'setSlideTransition') {
      applySetSlideTransition(parts, model, command);
    } else if (command.type === 'setBrandMark') {
      if (!host.asset)
        throw new OfficeError('permissionDenied', 'Host has not authorized the brand mark.');
      applyBrandMark(parts, host.asset(command.assetId));
    } else if (command.type === 'setSlideLayout') {
      const target = model.slides.find((slide) => slide.slideId === command.slideId);
      if (!target) throw new OfficeError('targetMissing', 'Slide not found.');
      const unmatched = applySetSlideLayout(parts, target.partName, command.layout);
      if (unmatched.length > 0) allocatedIds['unmatched'] = unmatched.join('\n');
    } else if (command.type === 'rearrangeTheme') {
      if (!isOfficeThemeId(command.theme))
        throw new OfficeError('operationInvalid', 'Theme is not an Office theme.');
      const unmatched = rearrangeThemeParts(parts, command.theme, command.variant, host);
      if (unmatched.length > 0) allocatedIds['unmatched'] = unmatched.join('\n');
    } else if (command.type === 'convertLegacy') {
      const converted = convertLegacyParts(parts);
      if (converted.mapped.length > 0) allocatedIds['mapped'] = converted.mapped.join('\n');
      if (converted.kept.length > 0) allocatedIds['kept'] = converted.kept.join('\n');
    } else if (command.type === 'insertTextBox' || command.type === 'insertDrawing') {
      applyInsertShapes(parts, model, command);
    } else if (command.type === 'deleteElement') {
      applyDeleteElement(parts, model, command);
    } else if (command.type === 'setElementOrder') {
      applyElementOrder(parts, model, command);
    } else if (command.type === 'groupElements') {
      applyGroupElements(parts, model, command);
    } else if (command.type === 'ungroupElement') {
      applyUngroupElement(parts, model, command);
    }
    model = projectDocument(parts, host, opened.sourceDigest);
    if (command.type === 'insertSlide' || command.type === 'duplicateSlide') {
      const created = model.slides.find((slide) => !beforeParts.has(slide.partName));
      if (created) {
        allocatedIds[command.clientRef] = created.slideId;
        const editable = created.elements.filter(
          (item) =>
            item.kind === 'shape' &&
            item.capability === 'editableVerified' &&
            item.paragraphs.length > 0
        );
        const source =
          command.type === 'duplicateSlide'
            ? beforeModel.slides.find((slide) => slide.slideId === command.sourceSlideId)
            : undefined;
        const clonedElement = (sourceElementId?: string) => {
          if (!source || !sourceElementId) return undefined;
          const sourceIndex = source.elements.findIndex(
            (element) => element.elementId === sourceElementId
          );
          return sourceIndex >= 0 ? created.elements[sourceIndex] : undefined;
        };
        const title =
          clonedElement(command.type === 'duplicateSlide' ? command.titleElementId : undefined) ??
          editable.find((item) => /title/i.test(item.name)) ??
          editable[0];
        const body =
          clonedElement(command.type === 'duplicateSlide' ? command.bodyElementId : undefined) ??
          editable.find((item) => item !== title && /(body|content|text)/i.test(item.name)) ??
          editable.find((item) => item !== title);
        if (title) allocatedIds[command.clientRef + ':title'] = title.elementId;
        if (body) allocatedIds[command.clientRef + ':body'] = body.elementId;
      }
    }
    if (command.type === 'duplicateElement') {
      const { slide, element } = findElement(beforeModel, command.elementId);
      const updated = model.slides.find((item) => item.slideId === slide.slideId)!;
      const clone = updated.elements[slide.elements.indexOf(element) + 1];
      if (
        !clone ||
        slide.elements.some((item) => item.elementId === clone.elementId) ||
        clone.kind !== element.kind
      )
        throw new OfficeError(
          'fidelityViolation',
          'Element was not duplicated beside its prototype.'
        );
      allocatedIds[command.clientRef] = clone.elementId;
      commandInverses = [{ type: 'deleteElement', elementId: clone.elementId }];
    }
    if (
      command.type === 'insertImage' ||
      command.type === 'insertTextBox' ||
      command.type === 'insertTable' ||
      command.type === 'insertChart'
    ) {
      const beforeIds = new Set(
        beforeModel.slides.flatMap((slide) => slide.elements.map((element) => element.elementId))
      );
      const created = model.slides
        .flatMap((slide) => slide.elements)
        .find(
          (element) =>
            !beforeIds.has(element.elementId) &&
            element.kind ===
              (command.type === 'insertImage'
                ? 'picture'
                : command.type === 'insertTable' || command.type === 'insertChart'
                  ? 'graphicFrame'
                  : 'shape')
        );
      if (created) allocatedIds[command.clientRef] = created.elementId;
    }
    if (assertF2(model, [command], allocatedIds, parts, beforeModel) !== 'pass')
      throw new OfficeError('fidelityViolation', 'Native command postcondition failed.');
    if (command.type === 'insertDrawing') {
      const slide = model.slides.find((item) => item.slideId === command.slideId)!;
      for (const layer of slide.elements.slice(-command.layers.length))
        inverse.push({ type: 'deleteElement', elementId: layer.elementId });
    } else if (commandInverses) inverse.push(...commandInverses);
    else inverse.push(inverseFor(command, allocatedIds));
    const touched = emptySet();
    const objectId =
      'elementId' in command && typeof command.elementId === 'string'
        ? command.elementId
        : 'slideId' in command && typeof command.slideId === 'string'
          ? command.slideId
          : 'clientRef' in command
            ? (allocatedIds[command.clientRef] ?? command.clientRef)
            : 'presentation';
    for (const name of new Set([...parts.keys(), ...beforePartMap.keys()])) {
      if (parts.get(name) !== beforePartMap.get(name)) {
        add(touched.readSet, objectId, name);
        add(touched.writeSet, objectId, name);
        add(touched.impactSet, objectId, name);
      }
    }
    impact = mergeImpact(impact, touched);
  }
  const replacements: Record<string, Uint8Array> = {};
  for (const [name, bytes] of parts) {
    if (opened.parts.get(name) !== bytes) {
      replacements[name] = bytes;
    }
  }
  const rewritten = replaceZipParts(opened.zip, replacements);
  rewritten.zip.entries = rewritten.zip.entries.filter((entry) => parts.has(entry.name));
  const output = writeZip(rewritten.zip);
  const outputDigest = host.sha256(output);
  const reopened = openDocument(output, host);
  const f1 = assertF1(
    opened,
    rewritten.preservedParts.filter((name) => parts.has(name)),
    reopened
  );
  // Every command was checked against its own resulting model, so repeated
  // writes in a batch remain legal. Verify serialization preserves that final
  // validated state byte-for-byte (including notes, tables and relationships).
  const f2 =
    [...parts].every(([name, bytes]) => {
      const actual = reopened.parts.get(name);
      return actual !== undefined && bytesEqual(bytes, actual);
    }) && reopened.parts.size === parts.size
      ? 'pass'
      : 'fail';
  const certificate: FidelityCertificate = {
    protocolVersion: 'office.fidelity.v1',
    status: fidelityStatus('notApplicable', f1, f2, 'notRun'),
    documentId: '',
    branchId: '',
    version: '',
    sourceDigest: opened.sourceDigest,
    outputDigest,
    kernelVersion: KERNEL_VERSION,
    f0: 'notApplicable',
    f1,
    f2,
    f3: 'notRun',
    unsupportedFeatures: inspectDocument(opened).unsupportedFeatures,
    notes: [
      'F0/F1/F2 verified. Render coverage is reported by the render operation with the high-fidelity-vector profile; F3 here is not an external pixel certificate.'
    ]
  };
  if (certificate.status === 'blocked') {
    throw new OfficeError('fidelityViolation', 'Authorized edit failed F1/F2 validation.', {
      f1,
      f2
    });
  }
  return {
    output,
    outputDigest,
    model: reopened.model,
    inverse,
    impact,
    allocatedIds,
    certificate,
    shortcutReceipts
  };
}

function resolveAllocated<T extends DocumentCommand>(
  command: T,
  allocated: Record<string, string>
): T {
  const next = { ...command };
  if ('elementId' in next && typeof next.elementId === 'string' && allocated[next.elementId])
    next.elementId = allocated[next.elementId]!;
  if ('slideId' in next && typeof next.slideId === 'string') {
    const mapped = allocated[next.slideId];
    if (mapped) {
      next.slideId = mapped;
    }
  }
  if ('afterSlideId' in next && typeof next.afterSlideId === 'string') {
    const mapped = allocated[next.afterSlideId];
    if (mapped) {
      next.afterSlideId = mapped;
    }
  }
  return next;
}

function inverseFor(command: DocumentCommand, allocated: Record<string, string>): DocumentCommand {
  if (command.type === 'insertSlide' || command.type === 'duplicateSlide') {
    return {
      type: 'deleteSlide',
      slideId: allocated[command.clientRef] ?? command.clientRef
    };
  }
  if (command.type === 'deleteSlide') {
    return {
      type: 'insertSlide',
      clientRef: `restore-${command.slideId}`,
      afterSlideId: undefined
    };
  }
  return command;
}

function assertF1(
  opened: OpenedDocument,
  preservedParts: string[],
  reopened: OpenedDocument
): FidelityCertificate['f1'] {
  const after = parseZip(reopened.sourceBlob);
  for (const name of preservedParts) {
    const before = opened.zip.entries.find((item) => item.name === name);
    const next = after.entries.find((item) => item.name === name);
    if (!before || !next || !rawCompressedEqual(before, next)) {
      return 'fail';
    }
  }
  return 'pass';
}

function retainedSoftBreakCount(element: ElementModel, after: string): number {
  const before = [...element.text];
  const next = [...after];
  const left = [
    ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(element.text)
  ].map((part) => part.segment);
  const right = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(after)].map(
    (part) => part.segment
  );
  let prefix = 0;
  let suffix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]
  )
    suffix++;
  const scalarLength = (value: string) => [...value].length;
  const changedStart = scalarLength(left.slice(0, prefix).join(''));
  const changedEnd = before.length - scalarLength(left.slice(left.length - suffix).join(''));
  const delta = next.length - before.length;
  const retained = new Set<number>();
  let paragraphOffset = 0;
  for (const paragraph of element.paragraphs) {
    let runOffset = 0;
    for (const run of paragraph.runs) {
      const chars = [...run.text];
      for (let index = 0; index < chars.length; index++) {
        if (chars[index] !== '\n') continue;
        const offset = paragraphOffset + runOffset + index;
        const mapped = offset < changedStart ? offset : offset >= changedEnd ? offset + delta : -1;
        if (mapped >= 0 && next[mapped] === '\n') retained.add(mapped);
      }
      runOffset += chars.length;
    }
    paragraphOffset += [...paragraph.text].length + 1;
  }
  return retained.size;
}

function assertF2(
  model: DocumentModel,
  commands: DocumentCommand[],
  allocated: Record<string, string> = {},
  parts: Map<string, Uint8Array>,
  before: DocumentModel
): FidelityCertificate['f2'] {
  for (const raw of commands) {
    const command = resolveAllocated(raw, allocated);
    if (command.type === 'setSoftBreak') {
      const after = findElement(model, command.elementId).element.paragraphs.find(
        (paragraph) => paragraph.paragraphId === command.paragraphId
      )?.text;
      const expected =
        command.action === 'insert'
          ? scalarSlice(command.expectedText, 0, command.offset) +
            '\n' +
            scalarSlice(command.expectedText, command.offset, scalarCount(command.expectedText))
          : scalarSlice(command.expectedText, 0, command.offset) +
            scalarSlice(
              command.expectedText,
              command.offset + 1,
              scalarCount(command.expectedText)
            );
      if (after !== expected) return 'fail';
      continue;
    }
    if (command.type === 'setTextBody' || command.type === 'replaceTextRange') {
      const { element } = findElement(model, command.elementId);
      if (command.type === 'setTextBody') {
        const expected = command.paragraphs
          .map((item) => item.runs.map((run) => run.text).join(''))
          .join('\n');
        const beforeElement = findElement(before, command.elementId).element;
        const expectedParagraphCount =
          command.stylePolicy === 'preserveRuns'
            ? command.paragraphs.length - retainedSoftBreakCount(beforeElement, expected)
            : command.paragraphs.length;
        if (element.text !== expected || element.paragraphs.length !== expectedParagraphCount) {
          return 'fail';
        }
        continue;
      }
      const text =
        (command.paragraphId
          ? element.paragraphs.find((item) => item.paragraphId === command.paragraphId)
          : element.paragraphs[0]
        )?.text ?? '';
      const previousElement = findElement(before, command.elementId).element;
      const previous =
        (command.paragraphId
          ? previousElement.paragraphs.find((item) => item.paragraphId === command.paragraphId)
          : previousElement.paragraphs[0]
        )?.text ?? '';
      const expected =
        scalarSlice(previous, 0, command.range.startScalar) +
        command.text +
        scalarSlice(previous, command.range.endScalar, scalarCount(previous));
      if (
        text !== expected ||
        element.paragraphs.some(
          (paragraph, index) =>
            paragraph.paragraphId !== (command.paragraphId ?? element.paragraphs[0]?.paragraphId) &&
            paragraph.text !== previousElement.paragraphs[index]?.text
        )
      ) {
        return 'fail';
      }
      continue;
    }
    if (
      command.type === 'insertSlide' &&
      (model.slides.length !== before.slides.length + 1 ||
        !model.slides.some(
          (slide) =>
            slide.slideId === allocated[command.clientRef] &&
            slide.elements.some((element) => element.text === (command.title ?? 'Untitled'))
        ))
    ) {
      return 'fail';
    }
    if (command.type === 'duplicateSlide') {
      const source = before.slides.find((slide) => slide.slideId === command.sourceSlideId);
      const created = model.slides.find((slide) => slide.slideId === allocated[command.clientRef]);
      const fingerprint = (slide: typeof source) =>
        JSON.stringify(
          slide?.elements.map((element) => [
            element.kind,
            element.name,
            element.text,
            element.xEmu,
            element.yEmu,
            element.cxEmu,
            element.cyEmu
          ])
        );
      if (
        !source ||
        !created ||
        model.slides.length !== before.slides.length + 1 ||
        fingerprint(source) !== fingerprint(created)
      )
        return 'fail';
    }
    if (
      command.type === 'deleteSlide' &&
      (model.slides.length !== before.slides.length - 1 ||
        model.slides.some((slide) => slide.slideId === command.slideId))
    ) {
      return 'fail';
    }
    if (command.type === 'setNotes') {
      const slide = model.slides.find((item) => item.slideId === command.slideId);
      const part = slide && notesPart(parts, slide.partName);
      if (!part || nativeText(notesBody(parts, part)) !== command.text) return 'fail';
    }
    if (
      command.type === 'setTableCell' &&
      nativeText(
        tableCell(parts, findElement(model, command.elementId).element, command.row, command.column)
      ) !== command.text
    )
      return 'fail';
    if (command.type === 'setTableCellFill') {
      const cell = tableCell(
        parts,
        findElement(model, command.elementId).element,
        command.row,
        command.column
      );
      const props = directChildren(cell, NS.drawing, 'tcPr')[0];
      const fill = props && directChildren(props, NS.drawing, 'solidFill')[0];
      const srgb = fill && directChildren(fill, NS.drawing, 'srgbClr')[0];
      const value = srgb && attr(srgb, 'val');
      const actual = value ? `#${value.toUpperCase()}` : undefined;
      const expected = command.fillColor === 'none' ? undefined : command.fillColor.toUpperCase();
      if (actual !== expected) return 'fail';
    }
    if (command.type === 'setTableCellAnchor') {
      const cell = tableCell(
        parts,
        findElement(model, command.elementId).element,
        command.row,
        command.column
      );
      const props = directChildren(cell, NS.drawing, 'tcPr')[0];
      const value = props && attr(props, 'anchor');
      const expected = { top: 't', center: 'ctr', bottom: 'b' }[command.anchor];
      if (value !== expected) return 'fail';
    }
    if (command.type === 'setTableStyle') {
      const table = elementsByNs(
        nativeElement(parts, findElement(model, command.elementId).element),
        NS.drawing,
        'tbl'
      )[0];
      const props = table && directChildren(table, NS.drawing, 'tblPr')[0];
      for (const [field, name] of [
        ['firstRow', 'firstRow'],
        ['lastRow', 'lastRow'],
        ['firstColumn', 'firstCol'],
        ['lastColumn', 'lastCol'],
        ['bandColumn', 'bandCol'],
        ['bandRow', 'bandRow']
      ] as const) {
        const value = command[field];
        if (value === undefined) continue;
        const actual = props && ['1', 'true'].includes(attr(props, name) ?? '');
        if (actual !== value) return 'fail';
      }
      if (command.styleId !== undefined) {
        const node = props && directChildren(props, NS.drawing, 'tableStyleId')[0];
        const actual = node
          ? node.children
              .filter((child) => child.kind === 'text')
              .map((child) => (child.kind === 'text' ? child.text : ''))
              .join('')
              .trim()
          : '';
        if (actual !== command.styleId) return 'fail';
      }
    }
    if (command.type === 'setTableColumnWidth') {
      const table = elementsByNs(
        nativeElement(parts, findElement(model, command.elementId).element),
        NS.drawing,
        'tbl'
      )[0];
      const grid = table && directChildren(table, NS.drawing, 'tblGrid')[0];
      const column = grid && directChildren(grid, NS.drawing, 'gridCol')[command.column];
      if (!column || Number(attr(column, 'w')) !== command.widthEmu) return 'fail';
    }
    if (command.type === 'setTableRowHeight') {
      const table = elementsByNs(
        nativeElement(parts, findElement(model, command.elementId).element),
        NS.drawing,
        'tbl'
      )[0];
      const row = table && directChildren(table, NS.drawing, 'tr')[command.row];
      if (!row || Number(attr(row, 'h')) !== command.heightEmu) return 'fail';
    }
    if (command.type === 'insertTableRow' || command.type === 'deleteTableRow') {
      const { element } = findElement(model, command.elementId);
      const previous = findElement(before, command.elementId).element;
      if (
        command.type === 'insertTableRow'
          ? element.cyEmu <= previous.cyEmu
          : element.cyEmu >= previous.cyEmu
      )
        return 'fail';
    }
    if (command.type === 'insertTableColumn' || command.type === 'deleteTableColumn') {
      const { element } = findElement(model, command.elementId);
      const previous = findElement(before, command.elementId).element;
      if (
        command.type === 'insertTableColumn'
          ? element.cxEmu <= previous.cxEmu
          : element.cxEmu >= previous.cxEmu
      )
        return 'fail';
    }
    if (command.type === 'setTransform') {
      const { element } = findElement(model, command.elementId);
      if (
        ['xEmu', 'yEmu', 'cxEmu', 'cyEmu'].some(
          (key) => element[key as 'xEmu'] !== command[key as 'xEmu']
        )
      )
        return 'fail';
      if (
        command.rotationDeg !== undefined &&
        Math.abs((element.rotationDeg ?? 0) - command.rotationDeg) > 0.01
      )
        return 'fail';
      if (command.flipH !== undefined && Boolean(element.flipH) !== command.flipH) return 'fail';
      if (command.flipV !== undefined && Boolean(element.flipV) !== command.flipV) return 'fail';
    }
    if (command.type === 'setPictureLum') {
      const { element } = findElement(model, command.elementId);
      const lum = pictureLumOf(parts, element);
      const expected = command.brightness === 0 && command.contrast === 0 ? undefined : command;
      if (
        (expected === undefined) !== (lum === undefined) ||
        (lum &&
          expected &&
          (Math.abs(lum.brightness - command.brightness) > 0.001 ||
            Math.abs(lum.contrast - command.contrast) > 0.001))
      )
        return 'fail';
    }
    if (command.type === 'setShapePreset') {
      const { element } = findElement(model, command.elementId);
      if (shapePresetOf(parts, element) !== command.preset) return 'fail';
    }
    if (command.type === 'setPictureTransparency') {
      const { element } = findElement(model, command.elementId);
      const transparency = pictureTransparencyOf(parts, element);
      const expected = command.transparency === 0 ? undefined : command.transparency;
      if ((expected === undefined) !== (transparency === undefined)) return 'fail';
      if (
        expected !== undefined &&
        transparency !== undefined &&
        Math.abs(transparency - expected) > 0.001
      )
        return 'fail';
    }
    if (command.type === 'setPictureGrayscale') {
      const { element } = findElement(model, command.elementId);
      if (pictureGrayscaleOf(parts, element) !== command.grayscale) return 'fail';
    }
    if (command.type === 'setElementStyle') {
      const element = findElement(model, command.elementId).element;
      if (
        command.fillColor !== undefined &&
        element.fillColor?.toUpperCase() !== command.fillColor.toUpperCase()
      )
        return 'fail';
      if (
        command.fillTransparency !== undefined &&
        // Transparency only writes onto an explicit solid fill: either this
        // command sets the colour, or the shape already carries one.
        (command.fillColor !== undefined ||
          (element.fillColor !== undefined && element.fillColor !== 'transparent')) &&
        Math.abs((element.fillTransparency ?? 0) - command.fillTransparency) > 0.011
      )
        return 'fail';
      // textAnchor is a body-level property, verified independently of runs.
      if (command.textAnchor !== undefined && element.textAnchor !== command.textAnchor)
        return 'fail';
      if (command.textInsets !== undefined) {
        const actual = element.textInsetsEmu;
        if (!actual) return 'fail';
        for (const side of ['left', 'right', 'top', 'bottom'] as const) {
          const expected = command.textInsets[side];
          if (expected !== undefined && actual[side] !== expected) return 'fail';
        }
      }
      if (command.autoFit !== undefined && element.autoFit !== command.autoFit) return 'fail';
      if (
        command.lineColor !== undefined &&
        (command.lineColor === 'none'
          ? element.lineColor !== undefined
          : element.lineColor?.toUpperCase() !== command.lineColor.toUpperCase())
      )
        return 'fail';
      if (
        command.lineWidthPt !== undefined &&
        element.lineColor !== undefined &&
        Math.abs((element.lineWidthPt ?? 0) - command.lineWidthPt) > 0.011
      )
        return 'fail';
      if (
        command.lineDash !== undefined &&
        (element.lineColor === undefined ||
          (command.lineDash === 'solid'
            ? element.lineDash !== undefined
            : element.lineDash !== command.lineDash))
      )
        return 'fail';
      // Arrowheads only attach to a visible line; a lineless shape ignores them.
      if (
        element.lineColor !== undefined &&
        ((command.lineStartArrow !== undefined &&
          Boolean(element.lineStartArrow) !== command.lineStartArrow) ||
          (command.lineEndArrow !== undefined &&
            Boolean(element.lineEndArrow) !== command.lineEndArrow))
      )
        return 'fail';
      if (
        command.lineTransparency !== undefined &&
        element.lineColor !== undefined &&
        Math.abs((element.lineTransparency ?? 0) - command.lineTransparency) > 0.011
      )
        return 'fail';
      if (command.shadow !== undefined && Boolean(element.shadow) !== command.shadow) return 'fail';
      if (command.glow !== undefined && Boolean(element.glow) !== command.glow) return 'fail';
      if (
        command.softEdgePt !== undefined &&
        Math.abs((element.softEdgePt ?? 0) - command.softEdgePt) > 0.011
      )
        return 'fail';
      if (element.paragraphs.some((paragraph) => paragraph.runs.length)) {
        if (
          command.textColor !== undefined &&
          (command.textColor === ''
            ? // Empty clears the explicit fill: no run colour may remain.
              element.textColor !== undefined
            : element.textColor?.toUpperCase() !== command.textColor.toUpperCase())
        )
          return 'fail';
        if (
          command.fontSizePt !== undefined &&
          Math.abs(((element.fontSize ?? 0) * 3) / 4 - command.fontSizePt) > 0.011
        )
          return 'fail';
        if (command.bold !== undefined && element.bold !== command.bold) return 'fail';
        if (command.italic !== undefined && element.italic !== command.italic) return 'fail';
        if (command.strike !== undefined && element.strike !== command.strike) return 'fail';
        if (
          command.characterSpacingPt !== undefined &&
          element.characterSpacingPt !== Math.round(command.characterSpacingPt * 100) / 100
        )
          return 'fail';
      }
      if (
        command.highlightColor !== undefined &&
        (element.highlightColor ?? 'transparent').toUpperCase() !==
          command.highlightColor.toUpperCase()
      )
        return 'fail';
      if (command.align !== undefined && element.align !== command.align) return 'fail';
      if (element.text !== findElement(before, command.elementId).element.text) return 'fail';
    }
    if (command.type === 'setTextRangeStyle') {
      const element = findElement(model, command.elementId).element;
      const previous = findElement(before, command.elementId).element;
      if (element.text !== previous.text) return 'fail';
      let touched = 0;
      for (const paragraph of element.paragraphs) {
        for (const run of paragraph.runs) {
          const left = Math.max(command.range.startScalar, run.startScalar);
          const right = Math.min(command.range.endScalar, run.endScalar);
          if (left >= right) continue;
          if (command.baseline !== undefined && (run.baseline ?? 0) !== command.baseline)
            return 'fail';
          if (
            command.fontSizePt !== undefined &&
            Math.abs(
              (run.fontSizePt ?? (element.fontSize ? (element.fontSize * 3) / 4 : 18)) -
                command.fontSizePt
            ) > 0.011
          )
            return 'fail';
          if (
            command.textColor !== undefined &&
            (command.textColor === ''
              ? // Empty clears the explicit fill: the run must inherit again.
                (run.color ?? element.textColor) !== undefined
              : (run.color ?? element.textColor)?.toUpperCase() !== command.textColor.toUpperCase())
          )
            return 'fail';
          if (
            command.highlightColor !== undefined &&
            (run.highlightColor ?? 'transparent').toUpperCase() !==
              command.highlightColor.toUpperCase()
          )
            return 'fail';
          if (command.bold !== undefined && (run.bold ?? element.bold ?? false) !== command.bold)
            return 'fail';
          if (
            command.italic !== undefined &&
            (run.italic ?? element.italic ?? false) !== command.italic
          )
            return 'fail';
          if (
            command.underline !== undefined &&
            (run.underline ?? element.underline ?? false) !== command.underline
          )
            return 'fail';
          if (
            command.strike !== undefined &&
            (run.strike ?? element.strike ?? false) !== command.strike
          )
            return 'fail';
          if (
            command.fontLatin !== undefined &&
            (run.latin ?? element.fontLatin ?? '') !== command.fontLatin
          )
            return 'fail';
          if (command.fontEa !== undefined && (run.ea ?? element.fontEa ?? '') !== command.fontEa)
            return 'fail';
          touched += right - left;
        }
      }
      if (touched !== [...command.expectedText.replaceAll('\n', '')].length) return 'fail';
    }
    // Theme- and master-level restyling must not touch content or geometry.
    const shapeFingerprint = (view: typeof model) =>
      JSON.stringify(
        view.slides.map((slide) => [
          slide.slideId,
          slide.elements.map((el) => [el.elementId, el.text, el.xEmu, el.yEmu, el.cxEmu, el.cyEmu])
        ])
      );
    if (
      [
        'applyTheme',
        'setThemeColors',
        'setThemeFonts',
        'setMasterBackground',
        'setSlideSize'
      ].includes(command.type) &&
      shapeFingerprint(model) !== shapeFingerprint(before)
    )
      return 'fail';
    if (command.type === 'setSlideSize') {
      // The deck page must actually carry the requested preset; a silent no-op
      // or a partial write would otherwise pass as success.
      const expected = { standard: [9_144_000, 6_858_000], widescreen: [12_192_000, 6_858_000] }[
        command.size
      ];
      if (model.pageWidthEmu !== expected[0] || model.pageHeightEmu !== expected[1]) return 'fail';
    }
    if (command.type === 'setSlideHidden') {
      const target = model.slides.find((slide) => slide.slideId === command.slideId);
      if (!target || target.hidden !== command.hidden) return 'fail';
    }
    if (command.type === 'setSlideBackground') {
      // A hex override must resolve to itself on that slide; the inherited
      // background is only meaningful when the override is absent.
      const target = model.slides.find((slide) => slide.slideId === command.slideId);
      if (!target) return 'fail';
      if (
        command.color.startsWith('#') &&
        target.backgroundColor?.toUpperCase() !== command.color.toUpperCase()
      )
        return 'fail';
    }
    if (
      command.type === 'deleteElement' &&
      model.slides.some((slide) => slide.elements.some((el) => el.elementId === command.elementId))
    )
      return 'fail';
    if (command.type === 'setElementOrder') {
      // Restacking must not touch content or geometry, and the element has to
      // end up at the slot the order asks for. Only top-level entries carry
      // z-order; group children move with their group. Compare content
      // order-independently, since a legitimate reorder changes the array.
      const contentFingerprint = (view: typeof model) =>
        JSON.stringify(
          view.slides.map((slide) => [
            slide.slideId,
            slide.elements
              .map((el) => [el.elementId, el.text, el.xEmu, el.yEmu, el.cxEmu, el.cyEmu])
              .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
          ])
        );
      if (contentFingerprint(model) !== contentFingerprint(before)) return 'fail';
      const topLevel = (view: typeof model) => {
        const slide = view.slides.find((item) =>
          item.elements.some((el) => el.elementId === command.elementId)
        );
        return slide?.elements.filter((el) => !el.parentId).map((el) => el.elementId);
      };
      const ids = topLevel(model);
      const priorIds = topLevel(before);
      if (!ids || !priorIds || ids.length !== priorIds.length) return 'fail';
      const expected = reorderIds(priorIds, priorIds.indexOf(command.elementId), command.order);
      if (ids.join('\u0000') !== expected.join('\u0000')) return 'fail';
    }
    if (command.type === 'setParagraphProps') {
      const { element } = findElement(model, command.elementId);
      if (element.text !== findElement(before, command.elementId).element.text) return 'fail';
      const index = command.paragraphId
        ? element.paragraphs.findIndex((item) => item.paragraphId === command.paragraphId)
        : 0;
      const body = directChildren(nativeElement(parts, element), NS.presentation, 'txBody')[0];
      const paragraph = body && directChildren(body, NS.drawing, 'p')[index];
      const pPr = paragraph && directChildren(paragraph, NS.drawing, 'pPr')[0];
      if (!pPr) return 'fail';
      const aligns = {
        left: 'l',
        center: 'ctr',
        right: 'r',
        justify: 'just',
        distribute: 'dist'
      } as const;
      if (command.align !== undefined && attr(pPr, 'algn') !== aligns[command.align]) return 'fail';
      if (command.indentLevel !== undefined && attr(pPr, 'lvl') !== String(command.indentLevel))
        return 'fail';
      const spacingValue = (holder: 'lnSpc' | 'spcBef' | 'spcAft'): string | undefined => {
        const node = directChildren(pPr, NS.drawing, holder)[0];
        if (!node) return undefined;
        // a:lnSpc stores the multiple as a:spcPct; a:spcBef/a:spcAft store
        // points as a:spcPts. Reading only spcPts rejected every lnSpc write.
        const percent = directChildren(node, NS.drawing, 'spcPct')[0];
        if (percent) return attr(percent, 'val');
        const pts = directChildren(node, NS.drawing, 'spcPts')[0];
        return pts ? attr(pts, 'val') : undefined;
      };
      if (
        command.lineSpacingPercent !== undefined &&
        spacingValue('lnSpc') !== String(Math.round(command.lineSpacingPercent * 1000))
      )
        return 'fail';
      if (
        command.spaceBeforePt !== undefined &&
        spacingValue('spcBef') !== String(Math.round(command.spaceBeforePt * 100))
      )
        return 'fail';
      if (
        command.spaceAfterPt !== undefined &&
        spacingValue('spcAft') !== String(Math.round(command.spaceAfterPt * 100))
      )
        return 'fail';
      if (command.bullet === 'none' && !directChildren(pPr, NS.drawing, 'buNone').length)
        return 'fail';
      if (command.bullet === 'char') {
        // A missing buChar is a failed postcondition, not a crash.
        const buChar = directChildren(pPr, NS.drawing, 'buChar')[0];
        if (!buChar || attr(buChar, 'char') !== command.bulletChar) return 'fail';
      }
      if (command.bullet === 'number') {
        const auto = directChildren(pPr, NS.drawing, 'buAutoNum')[0];
        if (!auto) return 'fail';
        if (
          command.bulletNumberType !== undefined &&
          (attr(auto, 'type') ?? 'arabicPeriod') !== command.bulletNumberType
        )
          return 'fail';
      }
      if (command.bulletColor !== undefined) {
        const buClr = directChildren(pPr, NS.drawing, 'buClr')[0];
        const srgb = buClr && directChildren(buClr, NS.drawing, 'srgbClr')[0];
        const value = srgb && attr(srgb, 'val');
        if (
          command.bulletColor === ''
            ? value !== undefined
            : value?.toUpperCase() !== command.bulletColor.slice(1).toUpperCase()
        )
          return 'fail';
      }
    }
    if (command.type === 'insertTable') {
      const slide = model.slides.find((item) => item.slideId === command.slideId);
      const prior = before.slides.find((item) => item.slideId === command.slideId);
      if (
        !slide ||
        !prior ||
        slide.elements.length !== prior.elements.length + 1 ||
        !allocated[command.clientRef]
      )
        return 'fail';
      const created = slide.elements.find(
        (item) => item.elementId === allocated[command.clientRef]
      );
      if (!created || created.kind !== 'graphicFrame') return 'fail';
      const cells = inspectTable(parts, created)?.cells;
      if (
        cells?.length !== command.rows * command.columns ||
        cells?.some(
          (cell) =>
            !cell.editable ||
            (command.cells && command.cells[cell.row]?.[cell.column] !== cell.text)
        )
      )
        return 'fail';
    }
    if (command.type === 'insertChart') {
      const slide = model.slides.find((item) => item.slideId === command.slideId);
      const prior = before.slides.find((item) => item.slideId === command.slideId);
      const created = slide?.elements.find(
        (item) => item.elementId === allocated[command.clientRef]
      );
      const chart = created && chartData(parts, created);
      if (
        !slide ||
        !prior ||
        slide.elements.length !== prior.elements.length + 1 ||
        !created ||
        !chart ||
        chart.kind !== command.chartType ||
        chart.categories.length !== command.categories.length ||
        chart.series.length !== command.series.length
      )
        return 'fail';
    }
    if (command.type === 'setChartData') {
      const chart = chartData(parts, findElement(model, command.elementId).element);
      if (
        !chart ||
        chart.kind !== command.chartType ||
        chart.categories.join('\u0000') !== command.categories.join('\u0000') ||
        chart.series.length !== command.series.length ||
        chart.series.some(
          (series, index) =>
            series.name !== command.series[index]?.name ||
            series.values.some((value, point) => value !== command.series[index]?.values[point])
        ) ||
        (command.showLegend !== undefined && Boolean(chart.showLegend) !== command.showLegend)
      )
        return 'fail';
    }
    if (command.type === 'insertDrawing') {
      const prior = before.slides.find((item) => item.slideId === command.slideId);
      const slide = model.slides.find((item) => item.slideId === command.slideId);
      const added = slide?.elements.slice(prior?.elements.length);
      if (
        !prior ||
        !added ||
        added.length !== command.layers.length ||
        added.some(
          (element, i) =>
            element.name !== command.layers[i]!.name ||
            element.text !== (command.layers[i]!.text ?? '')
        )
      )
        return 'fail';
    }
    if (command.type === 'insertTextBox') {
      const created = findElement(model, allocated[command.clientRef] ?? '').element;
      if (
        created.text !== command.text ||
        ['xEmu', 'yEmu', 'cxEmu', 'cyEmu'].some(
          (key) => created[key as 'xEmu'] !== command[key as 'xEmu']
        )
      )
        return 'fail';
    }
    if (command.type === 'moveSlide') {
      const index = model.slides.findIndex((item) => item.slideId === command.slideId);
      if (
        command.afterSlideId
          ? model.slides[index - 1]?.slideId !== command.afterSlideId
          : index !== 0
      )
        return 'fail';
    }
    if (command.type === 'insertImage') {
      const slide = model.slides.find((item) => item.slideId === command.slideId);
      const prior = before.slides.find((item) => item.slideId === command.slideId);
      if (
        !slide ||
        !prior ||
        slide.elements.length !== prior.elements.length + 1 ||
        !allocated[command.clientRef]
      )
        return 'fail';
    }
    if (command.type === 'groupElements') {
      // One new group must exist and every requested element must now be its child.
      const groups = model.slides.flatMap((slide) =>
        slide.elements.filter((element) => element.kind === 'group')
      );
      const beforeGroupIds = new Set(
        before.slides.flatMap((slide) =>
          slide.elements.filter((element) => element.kind === 'group').map((item) => item.elementId)
        )
      );
      const created = groups.find((group) => !beforeGroupIds.has(group.elementId));
      if (!created) return 'fail';
      const children = new Set(
        model.slides
          .flatMap((slide) => slide.elements)
          .filter((element) => element.parentId === created.elementId)
          .map((element) => element.elementId)
      );
      if (command.elementIds.some((id) => !children.has(id))) return 'fail';
    }
    if (command.type === 'ungroupElement') {
      // The group must be gone and no element may still point at it as parent.
      const stillGrouped = model.slides.some((slide) =>
        slide.elements.some((element) => element.elementId === command.elementId)
      );
      const orphans = model.slides.some((slide) =>
        slide.elements.some((element) => element.parentId === command.elementId)
      );
      if (stillGrouped || orphans) return 'fail';
    }
  }
  return 'pass';
}

export function verifyUnmodifiedExport(
  opened: OpenedDocument,
  exported: Uint8Array
): FidelityCertificate {
  const same = bytesEqual(opened.sourceBlob, exported);
  return {
    protocolVersion: 'office.fidelity.v1',
    status: same ? 'preserved' : 'blocked',
    documentId: '',
    branchId: '',
    version: '',
    sourceDigest: opened.sourceDigest,
    outputDigest: opened.sourceDigest,
    kernelVersion: KERNEL_VERSION,
    f0: same ? 'pass' : 'fail',
    f1: 'notApplicable',
    f2: 'notApplicable',
    f3: 'notRun',
    unsupportedFeatures: [],
    notes: ['F0 returns the immutable source blob. Identity mapping is sidecar-only.']
  };
}

export function requestDigest(host: KernelHost, batch: CommandBatch): string {
  return host.sha256(utf8Encode(stableSerialize(batch)));
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`;
}

// Master background resolved against the theme scheme; slides that define no
// background of their own report this as their effective color.
function inheritedMasterBackground(
  parts: Map<string, Uint8Array>,
  scheme?: Record<string, string>
): string | undefined {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/slideMasters\/[^/]+\.xml$/.test(name)) continue;
    const alias: Record<string, string> = {
      tx1: 'dk1',
      bg1: 'lt1',
      tx2: 'dk2',
      bg2: 'lt2'
    };
    const bg = elementsByNs(parseXml(bytes), NS.presentation, 'bg')[0];
    const properties = bg && directChildren(bg, NS.presentation, 'bgPr')[0];
    const fill = properties && directChildren(properties, NS.drawing, 'solidFill')[0];
    if (!fill) return undefined;
    const srgb = directChildren(fill, NS.drawing, 'srgbClr')[0];
    const hex = srgb && attr(srgb, 'val');
    if (hex && /^[a-f0-9]{6}$/i.test(hex)) return `#${hex.toUpperCase()}`;
    const ref = directChildren(fill, NS.drawing, 'schemeClr')[0];
    const slotRaw = ref && attr(ref, 'val');
    const slot = slotRaw && (scheme?.[alias[slotRaw] ?? slotRaw] ?? undefined);
    return slot ? `#${slot.toUpperCase()}` : undefined;
  }
  return undefined;
}
