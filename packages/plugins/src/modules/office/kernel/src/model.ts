import { utf8Encode } from './bytes.js';
import { graphemeSegments } from 'unicode-segmenter/grapheme';
import type { KernelHost } from './host.js';
import {
  G0_CAPABILITIES,
  OfficeError,
  type FeatureCapability,
  type FeatureState
} from './protocol.js';
import { attr, directChildren, elementsByNs, NS, type XmlElement } from './xml.js';

export interface TextRun {
  runId: string;
  text: string;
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
}

export interface Paragraph {
  fontSizePt?: number;
  paragraphId: string;
  runs: TextRun[];
  text: string;
  align?: 'left' | 'center' | 'right' | 'justify' | undefined;
  lineSpacing?: number | undefined;
  spaceBeforePt?: number | undefined;
  spaceAfterPt?: number | undefined;
  indentLevel?: number | undefined;
  bullet?: 'none' | 'char' | 'number' | undefined;
  bulletChar?: string | undefined;
  bulletColor?: string | undefined;
}

export interface ElementModel {
  elementId: string;
  kind: 'shape' | 'picture' | 'graphicFrame' | 'group' | 'unknown';
  name: string;
  sourceId: string;
  partName: string;
  parentId?: string | undefined;
  xEmu: number;
  yEmu: number;
  cxEmu: number;
  cyEmu: number;
  paragraphs: Paragraph[];
  text: string;
  capability: FeatureState;
  /** Explicit styles only; inherited theme/master styles remain draft-only. */
  fillColor?: string | undefined;
  /** Outline colour (#rrggbb), or 'none' when the shape has no line. */
  lineColor?: string | undefined;
  /** Outline width in points; undefined for the default hairline. */
  lineWidthPt?: number | undefined;
  textColor?: string | undefined;
  fontSize?: number | undefined;
  bold?: boolean | undefined;
  italic?: boolean | undefined;
  underline?: boolean | undefined;
  strike?: boolean | undefined;
  characterSpacingPt?: number | undefined;
  highlightColor?: string | undefined;
  align?: 'left' | 'center' | 'right' | undefined;
  fontLatin?: string | undefined;
  fontEa?: string | undefined;
  textInsetsEmu?: { left: number; right: number; top: number; bottom: number } | undefined;
  textAnchor?: 'top' | 'center' | 'bottom' | undefined;
  transformEditable: boolean;
}

export interface SlideModel {
  slideId: string;
  partName: string;
  orderKey: number;
  presentationSlideId: string;
  elements: ElementModel[];
  hidden: boolean;
  backgroundColor?: string | undefined;
}

export interface DocumentModel {
  pageWidthEmu: number;
  pageHeightEmu: number;
  slides: SlideModel[];
  unknownParts: string[];
}

export interface IdentityTable {
  slides: Record<string, string>;
  elements: Record<string, string>;
}

function uuidFrom(host: KernelHost, kind: string, material: string): string {
  const hex = host.sha256(utf8Encode(`${kind}:${material}`));
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export function stableId(host: KernelHost, kind: string, material: string): string {
  return uuidFrom(host, kind, material);
}

function scalars(text: string): string[] {
  return [...text];
}

export function scalarCount(text: string): number {
  return scalars(text).length;
}

export function scalarSlice(text: string, start: number, end: number): string {
  return scalars(text).slice(start, end).join('');
}

export function assertGraphemeBoundary(text: string, offset: number): void {
  const count = scalarCount(text);
  if (offset < 0 || offset > count) {
    throw new OfficeError('textPreconditionFailed', 'Text range is outside the target.', {
      offset,
      count
    });
  }
  let consumed = 0;
  if (offset === 0 || offset === count) {
    return;
  }
  for (const part of graphemeSegments(text)) {
    consumed += scalarCount(part.segment);
    if (consumed === offset) {
      return;
    }
    if (consumed > offset) {
      throw new OfficeError('textPreconditionFailed', 'Text range splits a grapheme cluster.', {
        offset
      });
    }
  }
}

function readEmu(element: XmlElement | undefined, name: string): number {
  if (!element) {
    return 0;
  }
  const value = attr(element, name);
  return value ? Number.parseInt(value, 10) || 0 : 0;
}

const SCHEME_ALIAS: Record<string, string> = {
  tx1: 'dk1',
  bg1: 'lt1',
  tx2: 'dk2',
  bg2: 'lt2'
};

function solidColor(
  element: XmlElement | undefined,
  scheme?: Record<string, string>
): string | undefined {
  if (element && directChildren(element, NS.drawing, 'noFill').length) return 'transparent';
  const fill = element && directChildren(element, NS.drawing, 'solidFill')[0];
  const srgb = fill && directChildren(fill, NS.drawing, 'srgbClr')[0];
  const hex = srgb && attr(srgb, 'val');
  if (hex) return /^[a-f0-9]{6}$/i.test(hex) ? `#${hex.toUpperCase()}` : undefined;
  const schemeRef = fill && directChildren(fill, NS.drawing, 'schemeClr')[0];
  const slot = schemeRef && attr(schemeRef, 'val');
  const value = slot && scheme?.[SCHEME_ALIAS[slot] ?? slot];
  return value ? `#${value.toUpperCase()}` : undefined;
}

/** A buClr container holds its colour child directly (srgbClr/schemeClr),
 * unlike a fill which wraps the colour in solidFill. */
function buClrColor(
  buClr: XmlElement | undefined,
  scheme?: Record<string, string>
): string | undefined {
  if (!buClr) return undefined;
  const srgb = directChildren(buClr, NS.drawing, 'srgbClr')[0];
  const hex = srgb && attr(srgb, 'val');
  if (hex) return /^[a-f0-9]{6}$/i.test(hex) ? `#${hex.toUpperCase()}` : undefined;
  const schemeRef = directChildren(buClr, NS.drawing, 'schemeClr')[0];
  const slot = schemeRef && attr(schemeRef, 'val');
  const value = slot && scheme?.[SCHEME_ALIAS[slot] ?? slot];
  return value ? `#${value.toUpperCase()}` : undefined;
}

/** Read the explicit outline of a shape from spPr/ln. No line, noFill line,
 * or an absent explicit colour yields no model line. */
function lineStyle(
  shapeProperties: XmlElement | undefined,
  scheme?: Record<string, string>
): { lineColor?: string | undefined; lineWidthPt?: number | undefined } {
  const ln = shapeProperties && directChildren(shapeProperties, NS.drawing, 'ln')[0];
  if (!ln || directChildren(ln, NS.drawing, 'noFill').length) return {};
  const color = solidColor(ln, scheme);
  if (!color) return {};
  const width = Number(attr(ln, 'w'));
  return {
    lineColor: color,
    lineWidthPt:
      Number.isFinite(width) && width > 0 ? Math.round((width / 12700) * 100) / 100 : undefined
  };
}

function highlightColor(
  properties: XmlElement | undefined,
  scheme?: Record<string, string>
): string | undefined {
  const highlight = properties && directChildren(properties, NS.drawing, 'highlight')[0];
  if (!highlight) return undefined;
  const color = highlight.children.find((child): child is XmlElement => child.kind === 'element');
  if (!color) return undefined;
  if (directChildren(color, NS.drawing, 'alpha').some((node) => attr(node, 'val') === '0'))
    return 'transparent';
  const hex = attr(color, 'val');
  if (color.localName === 'srgbClr' && hex && /^[a-f0-9]{6}$/i.test(hex))
    return `#${hex.toUpperCase()}`;
  const value = hex && scheme?.[SCHEME_ALIAS[hex] ?? hex];
  return value ? `#${value.toUpperCase()}` : undefined;
}

function textOf(element: XmlElement, ns: string, localName: string): string {
  return elementsByNs(element, ns, localName)
    .map((item) =>
      item.children
        .filter((child) => child.kind === 'text')
        .map((child) => (child.kind === 'text' ? child.text : ''))
        .join('')
    )
    .join('');
}

function primaryRunProperties(txBody: XmlElement): XmlElement | undefined {
  const runs = elementsByNs(txBody, NS.drawing, 'r');
  const scored = runs.map((run) => {
    const text = textOf(run, NS.drawing, 't');
    return {
      rPr: directChildren(run, NS.drawing, 'rPr')[0],
      cjk: /[\u3400-\u9fff]/.test(text)
    };
  });
  return (
    scored.find((item) => item.cjk && item.rPr)?.rPr ??
    scored.find((item) => item.rPr)?.rPr ??
    elementsByNs(txBody, NS.drawing, 'defRPr')[0] ??
    elementsByNs(txBody, NS.drawing, 'rPr')[0]
  );
}

/** Read a paragraph's bullet kind from its pPr, matching the writer in
 * style-ops applySetParagraphProps: buNone / buAutoNum / buChar. */
function paragraphBullet(
  pPr: XmlElement,
  scheme?: Record<string, string>
): { kind: 'none' | 'char' | 'number'; char?: string; color?: string } | undefined {
  if (directChildren(pPr, NS.drawing, 'buNone')[0]) return { kind: 'none' };
  // buClr is a colour container holding srgbClr/schemeClr directly (no
  // solidFill wrapper), so it cannot reuse solidColor.
  const buClr = directChildren(pPr, NS.drawing, 'buClr')[0];
  const color = buClrColor(buClr, scheme);
  if (directChildren(pPr, NS.drawing, 'buAutoNum')[0])
    return color ? { kind: 'number', color } : { kind: 'number' };
  const buChar = directChildren(pPr, NS.drawing, 'buChar')[0];
  if (buChar) {
    const char = attr(buChar, 'char');
    return {
      kind: 'char',
      ...(char ? { char } : {}),
      ...(color ? { color } : {})
    };
  }
  return undefined;
}

function paragraphsFrom(
  host: KernelHost,
  txBody: XmlElement,
  elementId: string,
  scheme?: Record<string, string>
): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let cursor = 0;
  directChildren(txBody, NS.drawing, 'p').forEach((paragraph, paragraphIndex) => {
    if (paragraphIndex > 0) cursor++;
    const runs: TextRun[] = [];
    let paragraphText = '';
    paragraph.children
      .filter(
        (child): child is XmlElement =>
          child.kind === 'element' &&
          child.ns === NS.drawing &&
          ['r', 'fld', 'br'].includes(child.localName)
      )
      .forEach((run, runIndex) => {
        const text = run.localName === 'br' ? '\n' : textOf(run, NS.drawing, 't');
        const start = cursor;
        cursor += scalarCount(text);
        const properties = directChildren(run, NS.drawing, 'rPr')[0];
        const baselineValue = properties ? attr(properties, 'baseline') : undefined;
        const baseline = baselineValue === undefined ? undefined : Number(baselineValue);
        const latin = properties && directChildren(properties, NS.drawing, 'latin')[0];
        const ea = properties && directChildren(properties, NS.drawing, 'ea')[0];
        const size = properties && Number(attr(properties, 'sz')) / 100;
        const underline = properties && attr(properties, 'u');
        const strike = properties && attr(properties, 'strike');
        const pPr = directChildren(paragraph, NS.drawing, 'pPr')[0];
        const defaults = pPr && directChildren(pPr, NS.drawing, 'defRPr')[0];
        const spacing =
          (properties && attr(properties, 'spc')) ?? (defaults && attr(defaults, 'spc'));
        runs.push({
          ...(spacing !== undefined && Number.isFinite(Number(spacing))
            ? { characterSpacingPt: Number(spacing) / 100 }
            : {}),
          ...(highlightColor(properties, scheme) !== undefined ||
          highlightColor(defaults, scheme) !== undefined
            ? {
                highlightColor:
                  highlightColor(properties, scheme) ?? highlightColor(defaults, scheme)
              }
            : {}),
          runId: stableId(host, 'run', `${elementId}:${paragraphIndex}:${runIndex}`),
          text,
          startScalar: start,
          endScalar: cursor,
          ...(baseline !== undefined && Number.isInteger(baseline) && Math.abs(baseline) <= 100000
            ? { baseline }
            : {}),
          ...(size && Number.isFinite(size) && size > 0 && size <= 5334
            ? { fontSizePt: size }
            : {}),
          ...(properties && attr(properties, 'b') !== undefined
            ? { bold: attr(properties, 'b') === '1' }
            : {}),
          ...(properties && attr(properties, 'i') !== undefined
            ? { italic: attr(properties, 'i') === '1' }
            : {}),
          ...(underline !== undefined ? { underline: underline !== 'none' } : {}),
          ...(strike !== undefined ? { strike: strike !== 'noStrike' } : {}),
          ...(properties && solidColor(properties, scheme)
            ? { color: solidColor(properties, scheme) }
            : {}),
          ...(latin && attr(latin, 'typeface') ? { latin: attr(latin, 'typeface') } : {}),
          ...(ea && attr(ea, 'typeface') ? { ea: attr(ea, 'typeface') } : {})
        });
        paragraphText += text;
      });
    const sizes = elementsByNs(paragraph, NS.drawing, 'rPr')
      .map((run) => Number(attr(run, 'sz')) / 100)
      .filter((size) => Number.isFinite(size) && size > 0);
    const pPr = directChildren(paragraph, NS.drawing, 'pPr')[0];
    const spacing = (name: 'spcBef' | 'spcAft') => {
      const node = pPr && directChildren(pPr, NS.drawing, name)[0];
      const points = node && directChildren(node, NS.drawing, 'spcPts')[0];
      const value = points && Number(attr(points, 'val')) / 100;
      return value && Number.isFinite(value) ? value : undefined;
    };
    const lineSpacing = pPr && directChildren(pPr, NS.drawing, 'lnSpc')[0];
    const percent = lineSpacing && directChildren(lineSpacing, NS.drawing, 'spcPct')[0];
    const points = lineSpacing && directChildren(lineSpacing, NS.drawing, 'spcPts')[0];
    const bullet = pPr && paragraphBullet(pPr, scheme);
    paragraphs.push({
      ...(sizes.length
        ? { fontSizePt: sizes.reduce((largest, size) => Math.max(largest, size), 0) }
        : {}),
      paragraphId: stableId(host, 'para', `${elementId}:${paragraphIndex}`),
      runs,
      text: paragraphText,
      ...(pPr && attr(pPr, 'algn')
        ? {
            align: (
              { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as const
            )[attr(pPr, 'algn') as 'l']
          }
        : {}),
      ...(percent && Number.isFinite(Number(attr(percent, 'val')))
        ? { lineSpacing: Number(attr(percent, 'val')) / 100000 }
        : points && Number.isFinite(Number(attr(points, 'val')))
          ? { lineSpacing: Number(attr(points, 'val')) / 100 / Math.max(1, sizes[0] ?? 18) }
          : {}),
      ...(spacing('spcBef') !== undefined ? { spaceBeforePt: spacing('spcBef') } : {}),
      ...(spacing('spcAft') !== undefined ? { spaceAfterPt: spacing('spcAft') } : {}),
      ...(pPr && attr(pPr, 'lvl') !== undefined && Number.isFinite(Number(attr(pPr, 'lvl')))
        ? { indentLevel: Number(attr(pPr, 'lvl')) }
        : {}),
      ...(bullet ? { bullet: bullet.kind } : {}),
      ...(bullet?.kind === 'char' && bullet.char ? { bulletChar: bullet.char } : {}),
      ...(bullet?.color ? { bulletColor: bullet.color } : {})
    });
  });
  return paragraphs;
}

// Editing uses paragraph scalar offsets against native <a:t> nodes. If a
// producer nests additional text nodes outside ordinary runs, the readable
// projection no longer has a one-to-one byte mapping. Keep such shapes
// readable, but do not advertise them as safely editable.
function hasUnsupportedTextMapping(txBody: XmlElement): boolean {
  if (elementsByNs(txBody, NS.drawing, 'fld').length) return true;
  for (const paragraph of directChildren(txBody, NS.drawing, 'p')) {
    const all = elementsByNs(paragraph, NS.drawing, 't');
    const ordinary = directChildren(paragraph, NS.drawing, 'r').flatMap((run) =>
      directChildren(run, NS.drawing, 't')
    );
    if (all.length !== ordinary.length || all.some((node, index) => node !== ordinary[index]))
      return true;
  }
  return false;
}

function capabilityFor(kind: ElementModel['kind']): FeatureState {
  return kind === 'shape' ? 'editableVerified' : 'preserveOnly';
}

function elementKind(localName: string): ElementModel['kind'] {
  if (localName === 'sp') {
    return 'shape';
  }
  if (localName === 'pic') {
    return 'picture';
  }
  if (localName === 'graphicFrame') {
    return 'graphicFrame';
  }
  if (localName === 'grpSp') {
    return 'group';
  }
  return 'unknown';
}

function placeholderKey(shape: XmlElement): string | undefined {
  const nvPr = elementsByNs(shape, NS.presentation, 'nvPr')[0];
  const ph = nvPr && elementsByNs(nvPr, NS.presentation, 'ph')[0];
  if (!ph) return undefined;
  return `${attr(ph, 'type') ?? 'body'}:${attr(ph, 'idx') ?? '0'}`;
}

function inheritedPlaceholder(
  layout: XmlElement,
  shape: XmlElement
): { off?: XmlElement | undefined; ext?: XmlElement | undefined } | undefined {
  const key = placeholderKey(shape);
  if (!key) return undefined;
  const match = elementsByNs(layout, NS.presentation, 'sp').find(
    (item) => placeholderKey(item) === key
  );
  const xfrm =
    match &&
    (elementsByNs(match, NS.drawing, 'xfrm')[0] ?? elementsByNs(match, NS.presentation, 'xfrm')[0]);
  if (!xfrm) return undefined;
  return {
    off: directChildren(xfrm, NS.drawing, 'off')[0],
    ext: directChildren(xfrm, NS.drawing, 'ext')[0]
  };
}

export function projectSlide(
  host: KernelHost,
  partName: string,
  root: XmlElement,
  _sourceDigest: string,
  orderKey: number,
  presentationSlideId: string,
  scheme?: Record<string, string>,
  inheritedBackground?: string,
  layoutRoot?: XmlElement
): SlideModel {
  const elements: ElementModel[] = [];
  walkTree(root, (element, ancestors) => {
    if (
      element.ns !== NS.presentation ||
      !['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'].includes(element.localName)
    ) {
      return;
    }
    const cNvPr = elementsByNs(element, NS.presentation, 'cNvPr')[0];
    const sourceId = cNvPr ? (attr(cNvPr, 'id') ?? '') : '';
    const name = cNvPr ? (attr(cNvPr, 'name') ?? element.localName) : element.localName;
    const elementId = stableId(host, 'el', `${partName}:${sourceId}:${name}`);
    const xfrm =
      elementsByNs(element, NS.drawing, 'xfrm')[0] ??
      elementsByNs(element, NS.presentation, 'xfrm')[0];
    const inherited = layoutRoot ? inheritedPlaceholder(layoutRoot, element) : undefined;
    const off = xfrm ? directChildren(xfrm, NS.drawing, 'off')[0] : inherited?.off;
    const ext = xfrm ? directChildren(xfrm, NS.drawing, 'ext')[0] : inherited?.ext;
    const txBody =
      directChildren(element, NS.presentation, 'txBody')[0] ??
      directChildren(element, NS.drawing, 'txBody')[0];
    const paragraphs = txBody ? paragraphsFrom(host, txBody, elementId, scheme) : [];
    const bodyProperties = txBody && directChildren(txBody, NS.drawing, 'bodyPr')[0];
    const shapeProperties = directChildren(element, NS.presentation, 'spPr')[0];
    const runProperties = txBody && primaryRunProperties(txBody);
    const paragraphProperties = txBody && elementsByNs(txBody, NS.drawing, 'pPr')[0];
    const fontSize = runProperties ? (Number(attr(runProperties, 'sz')) * 4) / 300 : 0;
    const underlineValue = runProperties ? attr(runProperties, 'u') : undefined;
    const strikeValue = runProperties ? attr(runProperties, 'strike') : undefined;
    const defaults = txBody && elementsByNs(txBody, NS.drawing, 'defRPr')[0];
    const spacing =
      (runProperties && attr(runProperties, 'spc')) ?? (defaults && attr(defaults, 'spc'));
    const latinNode = runProperties
      ? directChildren(runProperties, NS.drawing, 'latin')[0]
      : undefined;
    const eaNode = runProperties ? directChildren(runProperties, NS.drawing, 'ea')[0] : undefined;
    const kind = elementKind(element.localName);
    const group = ancestors
      .slice()
      .reverse()
      .find((node) => node.ns === NS.presentation && node.localName === 'grpSp');
    const groupProperties = group && elementsByNs(group, NS.presentation, 'cNvPr')[0];
    elements.push({
      elementId,
      kind,
      name,
      sourceId,
      partName,
      parentId: groupProperties
        ? stableId(
            host,
            'el',
            `${partName}:${attr(groupProperties, 'id')}:${attr(groupProperties, 'name')}`
          )
        : undefined,
      xEmu: readEmu(off, 'x'),
      yEmu: readEmu(off, 'y'),
      cxEmu: readEmu(ext, 'cx'),
      cyEmu: readEmu(ext, 'cy'),
      paragraphs,
      fillColor: solidColor(shapeProperties, scheme),
      ...lineStyle(shapeProperties, scheme),
      textColor: solidColor(runProperties, scheme),
      fontSize: fontSize > 0 && fontSize <= 5334 ? fontSize : undefined,
      bold: runProperties ? attr(runProperties, 'b') === '1' : undefined,
      italic: runProperties ? attr(runProperties, 'i') === '1' : undefined,
      underline: underlineValue !== undefined ? underlineValue !== 'none' : undefined,
      highlightColor: highlightColor(runProperties, scheme) ?? highlightColor(defaults, scheme),
      characterSpacingPt:
        spacing !== undefined && Number.isFinite(Number(spacing))
          ? Number(spacing) / 100
          : undefined,
      strike: strikeValue !== undefined ? strikeValue !== 'noStrike' : undefined,
      align: paragraphProperties
        ? ({ l: 'left', ctr: 'center', r: 'right' } as const)[
            attr(paragraphProperties, 'algn') as 'l'
          ]
        : undefined,
      fontLatin: (latinNode && attr(latinNode, 'typeface')) || undefined,
      fontEa: (eaNode && attr(eaNode, 'typeface')) || undefined,
      textInsetsEmu: bodyProperties
        ? {
            left: Number(attr(bodyProperties, 'lIns') ?? 91440),
            right: Number(attr(bodyProperties, 'rIns') ?? 91440),
            top: Number(attr(bodyProperties, 'tIns') ?? 45720),
            bottom: Number(attr(bodyProperties, 'bIns') ?? 45720)
          }
        : undefined,
      textAnchor:
        bodyProperties && attr(bodyProperties, 'anchor')
          ? ({ t: 'top', ctr: 'center', b: 'bottom', just: 'center', dist: 'center' } as const)[
              attr(bodyProperties, 'anchor') as 't'
            ]
          : undefined,
      transformEditable: Boolean(
        xfrm &&
        off &&
        ext &&
        !group &&
        kind !== 'group' &&
        !Number(attr(xfrm, 'rot')) &&
        !['1', 'true'].includes(attr(xfrm, 'flipH') ?? '') &&
        !['1', 'true'].includes(attr(xfrm, 'flipV') ?? '')
      ),
      text: paragraphs.map((item) => item.text).join('\n'),
      capability: txBody && hasUnsupportedTextMapping(txBody) ? 'preserveOnly' : capabilityFor(kind)
    });
  });
  const ids = elements.map((element) => element.sourceId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !/^\d+$/.test(id)))
    throw new OfficeError('packageRejected', 'Duplicate or missing native shape IDs.');
  return {
    slideId: stableId(host, 'slide', partName),
    partName,
    orderKey,
    presentationSlideId,
    elements,
    hidden: false,
    // Slides without their own background inherit the master background.
    backgroundColor:
      solidColor(elementsByNs(root, NS.presentation, 'bgPr')[0], scheme) ?? inheritedBackground
  };
}

function walkTree(
  root: XmlElement,
  visit: (element: XmlElement, ancestors: XmlElement[]) => void,
  ancestors: XmlElement[] = []
): void {
  visit(root, ancestors);
  for (const child of root.children) {
    if (child.kind === 'element') {
      walkTree(child, visit, [...ancestors, root]);
    }
  }
}

export function findElement(
  model: DocumentModel,
  elementId: string
): { slide: SlideModel; element: ElementModel } {
  for (const slide of model.slides) {
    const element = slide.elements.find((item) => item.elementId === elementId);
    if (element) {
      return { slide, element };
    }
  }
  throw new OfficeError('targetMissing', `Element ${elementId} was not found.`);
}

export function layoutOverflow(element: ElementModel): {
  overflow: boolean;
  estimatedWidthEmu: number;
} {
  const chars = scalarCount(element.text.replaceAll('\n', ''));
  const cjk = [...element.text].filter((char) => char > '\u007f').length;
  const ascii = Math.max(0, chars - cjk);
  const estimatedWidthEmu = cjk * 228600 + ascii * 114300;
  return {
    overflow: estimatedWidthEmu > element.cxEmu && element.cxEmu > 0,
    estimatedWidthEmu
  };
}

/** Conservative geometry-aware text occupancy estimate. It intentionally uses
 * the element's real EMU bounds instead of one global character cap: a title,
 * a KPI card and a full-page body box therefore receive different limits.
 * Paragraph lineSpacing (a:lnSpc multiple) scales the per-line pitch so an
 * enlarged spacing cannot slip visually overflowing edits past the guard. */
export function textOccupancy(
  element: Pick<ElementModel, 'cxEmu' | 'cyEmu' | 'fontSize' | 'characterSpacingPt'>,
  paragraphs: Array<{
    text: string;
    fontSizePt?: number | undefined;
    lineSpacing?: number | undefined;
    runs?: ReadonlyArray<{ text: string; characterSpacingPt?: number | undefined }>;
  }>
): {
  ratio: number;
  estimatedHeightPt: number;
  availableHeightPt: number;
  estimatedLines: number;
  estimatedMaxLines: number;
  approximateCJKPerLine: number;
} {
  if (element.cxEmu <= 0 || element.cyEmu <= 0) {
    return {
      ratio: 0,
      estimatedHeightPt: 0,
      availableHeightPt: 0,
      estimatedLines: 0,
      estimatedMaxLines: 0,
      approximateCJKPerLine: 0
    };
  }
  const availableWidthPt = Math.max(8, element.cxEmu / 12700 - 12);
  const availableHeightPt = Math.max(8, element.cyEmu / 12700 - 8);
  const inheritedSize = Math.max(8, Math.min(96, ((element.fontSize ?? 24) * 3) / 4));
  let estimatedHeightPt = 0;
  let estimatedLines = 0;
  for (const paragraph of paragraphs) {
    const fontSize = Math.max(8, Math.min(96, paragraph.fontSizePt ?? inheritedSize));
    const spacing = paragraph.runs?.length
      ? paragraph.runs.flatMap((run) =>
          [...graphemeSegments(run.text)].map((part) => ({
            text: part.segment,
            spacing: run.characterSpacingPt ?? 0
          }))
        )
      : [...graphemeSegments(paragraph.text)].map((part) => ({
          text: part.segment,
          spacing: element.characterSpacingPt ?? 0
        }));
    const extraByLine: number[] = [0];
    for (const part of spacing) {
      if (part.text === '\n') extraByLine.push(0);
      else extraByLine[extraByLine.length - 1]! += part.spacing;
    }
    const segments = paragraph.text.split('\n');
    let visualLines = 0;
    for (const [index, segment] of segments.entries()) {
      const width = [...segment].reduce((sum, char) => {
        if (/\s/u.test(char)) return sum + fontSize * 0.34;
        return sum + fontSize * (char.codePointAt(0)! > 255 ? 1 : 0.56);
      }, 0);
      visualLines += Math.max(
        1,
        Math.ceil(Math.max(0, width + (extraByLine[index] ?? 0)) / availableWidthPt)
      );
    }
    estimatedHeightPt +=
      visualLines * fontSize * 1.24 * (paragraph.lineSpacing ?? 1) + Math.min(8, fontSize * 0.28);
    estimatedLines += visualLines;
  }
  // Mixed-size paragraphs have a different capacity from a box filled with its first run.
  const mixedSizes = paragraphs.some(
    (p) => p.fontSizePt !== undefined && p.fontSizePt !== inheritedSize
  );
  // Capacity in whole lines of the inherited size at the widest spacing in
  // play; the protocol bounds the multiple at 0.1–10.
  const spacingMultiplier = Math.max(
    0.1,
    ...paragraphs.map((paragraph) => paragraph.lineSpacing ?? 1)
  );
  const lineCapacity =
    mixedSizes && estimatedHeightPt > 0
      ? Math.floor((estimatedLines * availableHeightPt) / estimatedHeightPt)
      : Math.floor(
          (availableHeightPt - Math.min(8, inheritedSize * 0.28)) /
            (inheritedSize * 1.24 * spacingMultiplier)
        );
  return {
    ratio: estimatedHeightPt / availableHeightPt,
    estimatedHeightPt,
    availableHeightPt,
    estimatedLines,
    estimatedMaxLines: Math.max(0, lineCapacity),
    approximateCJKPerLine: Math.max(0, Math.floor(availableWidthPt / inheritedSize))
  };
}

export function g0Capabilities(): Record<string, FeatureCapability> {
  // No structuredClone: the embedded runtime (goja) lacks it and the object is
  // a flat two-level record.
  const copy: Record<string, FeatureCapability> = {};
  for (const [key, value] of Object.entries(G0_CAPABILITIES)) {
    copy[key] = { ...value };
  }
  return copy;
}
