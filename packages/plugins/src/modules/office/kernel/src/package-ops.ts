import { placePicture } from './picture.js';
import { isStandaloneValue, usesBriefingTheme } from './briefing.js';
import { canvasBox } from './drawing.js';
import { chartAxisScale, chartLayout, compactBarLabels } from './chart-layout.js';
import { bytesEqual, utf8Encode, utf8Decode } from './bytes.js';
import { chartColumnName, chartWorkbook, fitsChartWorkbook } from './chart-workbook.js';
import { MAX_PART_BYTES, MAX_XML_NODES, type KernelHost } from './host.js';
import { blankSlideXml } from './create.js';
import { themedSlideXml } from './templates.js';
import { isOfficeThemeId, OFFICE_THEME_TABLE_STYLE, officeChartStyle } from './theme-ids.js';
import {
  dataMediaSlot,
  layoutGeometry,
  placeholderSlideXml,
  tableSizeAttributes,
  slideLayoutMedia
} from './theme-slide.js';
import {
  findElement,
  textOccupancy,
  type DocumentModel,
  type SlideModel,
  type ElementModel
} from './model.js';
import { parseChart, type DisplayChart } from './render-chart.js';
import {
  OfficeError,
  type DeleteSlideCommand,
  type DuplicateSlideCommand,
  type InsertChartCommand,
  type InsertImageCommand,
  type InsertSlideCommand,
  type InsertTableCommand,
  type MoveSlideCommand,
  type OfficeChartKind,
  type OfficeChartSeries,
  type SetChartDataCommand,
  type SetNotesCommand,
  type SetSlideHiddenCommand,
  type SetSlideBackgroundCommand,
  type SetSlideFooterCommand,
  type SetSlideNumberCommand,
  type SetSlideTransitionCommand,
  type SetElementHyperlinkCommand,
  type SetPictureCropCommand,
  type SetTextColumnsCommand,
  type SetTextDirectionCommand,
  type SetTableCellCommand,
  type SetTableCellAnchorCommand,
  type SetTableColumnWidthCommand,
  type SetTableRowHeightCommand,
  type SetTableCellFillCommand,
  type SetTableStyleCommand,
  type SetPictureLumCommand,
  type SetShapePresetCommand,
  type SetPictureTransparencyCommand,
  type SetPictureGrayscaleCommand,
  type SetTransformCommand
} from './protocol.js';
import {
  applyBytePatches,
  attr,
  directChildren,
  elementsByNs,
  NS,
  parseXml,
  escapeXmlText,
  serializeParagraph,
  type XmlElement
} from './xml.js';

export type PartMap = Map<string, Uint8Array>;
const relType = NS.relationships + '/';
const presentationName = 'ppt/presentation.xml';
const presentationRels = 'ppt/_rels/presentation.xml.rels';
const typesName = '[Content_Types].xml';
const esc = (text: string) =>
  escapeXmlText(text).replaceAll('"', '&quot;').replaceAll("'", '&apos;');

function requirePart(parts: PartMap, name: string): Uint8Array {
  const bytes = parts.get(name);
  if (!bytes) throw new OfficeError('packageInvalid', 'Missing part ' + name);
  return bytes;
}
export function relsPath(part: string): string {
  const slash = part.lastIndexOf('/');
  return part.slice(0, slash + 1) + '_rels/' + part.slice(slash + 1) + '.rels';
}
export function resolveTarget(source: string, target: string): string {
  const components: string[] = [];
  const path = target.startsWith('/')
    ? target.slice(1)
    : source.slice(0, source.lastIndexOf('/') + 1) + target;
  for (const item of path.split('/')) {
    if (!item || item === '.') continue;
    if (item === '..') {
      if (!components.length)
        throw new OfficeError('packageRejected', 'Relationship escapes package.');
      components.pop();
    } else components.push(item);
  }
  return components.join('/');
}
function relativeTarget(source: string, target: string): string {
  const left = source.split('/').slice(0, -1),
    right = target.split('/');
  while (left.length && left[0] === right[0]) {
    left.shift();
    right.shift();
  }
  return '../'.repeat(left.length) + right.join('/');
}
function relationships(parts: PartMap, source: string): XmlElement[] {
  const data = parts.get(relsPath(source));
  return data ? elementsByNs(parseXml(data), NS.packageRelationships, 'Relationship') : [];
}
function ensureRels(parts: PartMap, source: string): void {
  if (!parts.has(relsPath(source)))
    parts.set(
      relsPath(source),
      utf8Encode('<Relationships xmlns="' + NS.packageRelationships + '"></Relationships>')
    );
}
function append(parts: PartMap, name: string, parent: XmlElement, fragment: string): void {
  const data = requirePart(parts, name);
  const open = utf8Decode(data.slice(parent.start, parent.openEnd));
  const patch = open.endsWith('/>')
    ? {
        start: parent.start,
        end: parent.end,
        bytes: utf8Encode(open.slice(0, -2) + '>' + fragment + '</' + parent.rawName + '>')
      }
    : {
        start: parent.closeStart,
        end: parent.closeStart,
        bytes: utf8Encode(fragment)
      };
  parts.set(name, applyBytePatches(data, [patch]));
}
function appendRoot(parts: PartMap, name: string, fragment: string): void {
  append(parts, name, parseXml(requirePart(parts, name)), fragment);
}
function removeNodes(parts: PartMap, name: string, nodes: XmlElement[]): void {
  if (nodes.length)
    parts.set(
      name,
      applyBytePatches(
        requirePart(parts, name),
        nodes.map((node) => ({
          start: node.start,
          end: node.end,
          bytes: new Uint8Array()
        }))
      )
    );
}
function nextPart(parts: PartMap, prefix: string, extension: string): string {
  let index = 1;
  while (parts.has(prefix + index + extension)) index++;
  // IDs are scoped by a baseline version. Reusing a deleted ZIP name is safe:
  // no command/proposal may apply without its original version precondition.
  return prefix + index + extension;
}
function addRelationship(parts: PartMap, source: string, target: string, type: string): string {
  ensureRels(parts, source);
  const ids = new Set(relationships(parts, source).map((item) => attr(item, 'Id')));
  let number = 1;
  while (ids.has('rId' + number)) number++;
  const id = 'rId' + number;
  appendRoot(
    parts,
    relsPath(source),
    '<Relationship xmlns="' +
      NS.packageRelationships +
      '" Id="' +
      id +
      '" Type="' +
      relType +
      type +
      '" Target="' +
      esc(relativeTarget(source, target)) +
      '"/>'
  );
  return id;
}
/** Add an External relationship (used for hyperlinks) and return its rId. */
function addExternalRelationship(parts: PartMap, source: string, url: string): string {
  ensureRels(parts, source);
  const ids = new Set(relationships(parts, source).map((item) => attr(item, 'Id')));
  let number = 1;
  while (ids.has('rId' + number)) number++;
  const id = 'rId' + number;
  appendRoot(
    parts,
    relsPath(source),
    '<Relationship xmlns="' +
      NS.packageRelationships +
      '" Id="' +
      id +
      '" Type="' +
      relType +
      'hyperlink" Target="' +
      esc(url) +
      '" TargetMode="External"/>'
  );
  return id;
}
function contentType(parts: PartMap, name: string, type: string): void {
  const root = parseXml(requirePart(parts, typesName));
  const found = elementsByNs(root, NS.contentTypes, 'Override').find(
    (item) => attr(item, 'PartName') === '/' + name
  );
  if (found) {
    if (attr(found, 'ContentType') !== type)
      throw new OfficeError('packageInvalid', 'Content type conflict.');
    return;
  }
  appendRoot(
    parts,
    typesName,
    '<Override xmlns="' +
      NS.contentTypes +
      '" PartName="/' +
      esc(name) +
      '" ContentType="' +
      type +
      '"/>'
  );
}
function copyContentType(parts: PartMap, source: string, target: string): void {
  const override = elementsByNs(
    parseXml(requirePart(parts, typesName)),
    NS.contentTypes,
    'Override'
  ).find((item) => attr(item, 'PartName') === '/' + source);
  const type = override && attr(override, 'ContentType');
  if (type) contentType(parts, target, type);
}
function slide(model: DocumentModel, id: string): SlideModel {
  const value = model.slides.find((item) => item.slideId === id);
  if (!value) throw new OfficeError('targetMissing', 'Slide not found.');
  return value;
}
function slideList(parts: PartMap): XmlElement {
  const list = elementsByNs(
    parseXml(requirePart(parts, presentationName)),
    NS.presentation,
    'sldIdLst'
  )[0];
  if (!list)
    throw new OfficeError('unsupportedFeature', 'Presentation has no editable slide list.');
  return list;
}

function insertPresentationSlide(
  parts: PartMap,
  model: DocumentModel,
  part: string,
  after?: SlideModel
): void {
  const rid = addRelationship(parts, presentationName, part, 'slide');
  const id = Math.max(255, ...model.slides.map((item) => Number(item.presentationSlideId))) + 1;
  const tag =
    '<p:sldId xmlns:p="' +
    NS.presentation +
    '" xmlns:r="' +
    NS.relationships +
    '" id="' +
    id +
    '" r:id="' +
    rid +
    '"/>';
  const data = requirePart(parts, presentationName),
    list = slideList(parts);
  const afterTag =
    after &&
    directChildren(list, NS.presentation, 'sldId').find(
      (item) => attr(item, 'id') === after.presentationSlideId
    );
  if (afterTag)
    parts.set(
      presentationName,
      applyBytePatches(data, [{ start: afterTag.end, end: afterTag.end, bytes: utf8Encode(tag) }])
    );
  else append(parts, presentationName, list, tag);
  contentType(
    parts,
    part,
    'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
  );
}

export function applyInsertSlide(
  parts: PartMap,
  model: DocumentModel,
  command: InsertSlideCommand
): PartMap {
  const part = nextPart(parts, 'ppt/slides/slide', '.xml');
  const after = command.afterSlideId ? slide(model, command.afterSlideId) : model.slides.at(-1);
  const source = after ?? model.slides[0];
  const layout =
    source &&
    relationships(parts, source.partName).find(
      (item) => attr(item, 'Type') === relType + 'slideLayout'
    );
  if (!source || !layout)
    throw new OfficeError('unsupportedFeature', 'A native slide layout is required.');
  // A blank page without a named layout inherits only this layout
  // relationship; its placeholder geometry stays the fixed blank-slide template.
  const named = command.layout ? layoutGeometry(parts, command.layout) : undefined;
  if (!named && command.layout && layoutGeometry(parts, 'cover'))
    throw new OfficeError('operationInvalid', `这份演示文稿没有版式 ${command.layout}。`);
  if (!named && isOfficeThemeId(command.theme))
    throw new OfficeError('unsupportedFeature', '这份演示文稿没有该主题的版式。请先用该主题新建。');
  const legacyTheme = isOfficeThemeId(command.theme) ? 'business' : (command.theme ?? 'business');
  parts.set(
    part,
    named
      ? placeholderSlideXml(
          command.headline
            ? {
                ...named,
                title: canvasBox(command.headline, model.pageWidthEmu, model.pageHeightEmu),
                titlePt: command.headline.size
              }
            : named,
          {
            title: command.title ?? 'Untitled',
            bodies: command.bullets ?? []
          }
        )
      : command.theme || command.layout || command.bullets
        ? themedSlideXml(
            command.title ?? 'Untitled',
            command.bullets ?? [],
            legacyTheme,
            command.layout ?? 'bullets',
            model.pageWidthEmu,
            model.pageHeightEmu,
            command.headline
          )
        : blankSlideXml(command.title ?? 'Untitled')
  );
  addRelationship(
    parts,
    part,
    named ? named.part : resolveTarget(source.partName, attr(layout, 'Target') ?? ''),
    'slideLayout'
  );
  insertPresentationSlide(parts, model, part, after);
  return parts;
}

/** Clone the actual uploaded slide rather than synthesizing a visually similar
 * replacement. Shared template assets (layout/master/media) remain shared;
 * mutable chart XML is copied so a later data edit cannot alter the source. */
export function applyDuplicateSlide(
  parts: PartMap,
  model: DocumentModel,
  command: DuplicateSlideCommand
): PartMap {
  const source = slide(model, command.sourceSlideId);
  const after = command.afterSlideId ? slide(model, command.afterSlideId) : model.slides.at(-1);
  const part = nextPart(parts, 'ppt/slides/slide', '.xml');
  parts.set(part, requirePart(parts, source.partName).slice());
  const rels = relationships(parts, source.partName)
    .filter((item) => {
      const type = attr(item, 'Type') ?? '';
      return !type.endsWith('/notesSlide') && !type.toLowerCase().includes('comment');
    })
    .map((item) => {
      const id = attr(item, 'Id') ?? '';
      const type = attr(item, 'Type') ?? '';
      const external = attr(item, 'TargetMode') === 'External';
      let target = attr(item, 'Target') ?? '';
      if (!external && type.endsWith('/chart')) {
        const sourceChart = resolveTarget(source.partName, target);
        const clonedChart = nextPart(parts, 'ppt/charts/chart', '.xml');
        parts.set(clonedChart, requirePart(parts, sourceChart).slice());
        const chartRels = parts.get(relsPath(sourceChart));
        if (chartRels) {
          parts.set(relsPath(clonedChart), chartRels.slice());
          const sourceBook = chartWorkbookSource(parts, sourceChart);
          if (sourceBook) {
            const clonedBook = nextPart(parts, chartWorkbookPrefix, '.xlsx');
            parts.set(clonedBook, requirePart(parts, sourceBook.part).slice());
            copyContentType(parts, sourceBook.part, clonedBook);
            parts.set(
              relsPath(clonedChart),
              applyBytePatches(chartRels, [
                {
                  start: sourceBook.target.valueStart,
                  end: sourceBook.target.valueEnd,
                  bytes: utf8Encode(relativeTarget(clonedChart, clonedBook))
                }
              ])
            );
          }
        }
        copyContentType(parts, sourceChart, clonedChart);
        target = relativeTarget(part, clonedChart);
      }
      return `<Relationship Id="${esc(id)}" Type="${esc(type)}" Target="${esc(target)}"${external ? ' TargetMode="External"' : ''}/>`;
    })
    .join('');
  parts.set(
    relsPath(part),
    utf8Encode(`<Relationships xmlns="${NS.packageRelationships}">${rels}</Relationships>`)
  );
  insertPresentationSlide(parts, model, part, after);
  return parts;
}

function rewriteSlideOrder(parts: PartMap, slides: SlideModel[]): void {
  const data = requirePart(parts, presentationName),
    list = slideList(parts);
  const tags = directChildren(list, NS.presentation, 'sldId');
  const next = slides
    .map((item) => {
      const tag = tags.find((tag) => attr(tag, 'id') === item.presentationSlideId);
      if (!tag) throw new OfficeError('packageInvalid', 'Slide order has no native entry.');
      return utf8Decode(data.slice(tag.start, tag.end));
    })
    .join('');
  parts.set(
    presentationName,
    applyBytePatches(data, [{ start: list.openEnd, end: list.closeStart, bytes: utf8Encode(next) }])
  );
}
export function applyMoveSlide(
  parts: PartMap,
  model: DocumentModel,
  command: MoveSlideCommand
): PartMap {
  const target = slide(model, command.slideId);
  if (command.afterSlideId === command.slideId)
    throw new OfficeError('operationInvalid', 'Cannot move a slide after itself.');
  if (command.afterSlideId) slide(model, command.afterSlideId);
  const order = model.slides.filter((item) => item.slideId !== target.slideId);
  const index = command.afterSlideId
    ? order.findIndex((item) => item.slideId === command.afterSlideId)
    : -1;
  order.splice(index + 1, 0, target);
  rewriteSlideOrder(parts, order);
  return parts;
}
export function applyDeleteSlide(
  parts: PartMap,
  model: DocumentModel,
  command: DeleteSlideCommand
): PartMap {
  if (model.slides.length <= 1)
    throw new OfficeError('operationInvalid', 'Keep at least one slide.');
  const target = slide(model, command.slideId);
  rewriteSlideOrder(
    parts,
    model.slides.filter((item) => item.slideId !== target.slideId)
  );
  removeNodes(
    parts,
    presentationRels,
    relationships(parts, presentationName).filter(
      (item) =>
        attr(item, 'TargetMode') !== 'External' &&
        resolveTarget(presentationName, attr(item, 'Target') ?? '') === target.partName
    )
  );
  const removed = new Set<string>();
  const pending = [target.partName];
  while (pending.length) {
    const part = pending.pop()!;
    if (removed.has(part) || !parts.has(part)) continue;
    const outgoing = relationships(parts, part)
      .filter((item) => attr(item, 'TargetMode') !== 'External')
      .map((item) => resolveTarget(part, attr(item, 'Target') ?? ''));
    parts.delete(part);
    parts.delete(relsPath(part));
    removed.add(part);
    for (const dependency of outgoing) {
      if (dependency === presentationName || dependency === typesName) continue;
      if (!hasIncoming(parts, dependency)) pending.push(dependency);
    }
  }
  if (hasIncoming(parts, target.partName))
    throw new OfficeError(
      'unsupportedFeature',
      'Other slides or custom parts still reference this slide.'
    );
  removeNodes(
    parts,
    typesName,
    elementsByNs(parseXml(requirePart(parts, typesName)), NS.contentTypes, 'Override').filter(
      (item) => removed.has((attr(item, 'PartName') ?? '').replace(/^\//, ''))
    )
  );
  return parts;
}
function hasIncoming(
  parts: PartMap,
  target: string,
  except?: { source: string; id: string }
): boolean {
  for (const [name, data] of parts) {
    if (!name.endsWith('.rels')) continue;
    const source = name.replace(/(^|\/)_rels\//, '$1').replace(/\.rels$/, '');
    if (
      elementsByNs(parseXml(data), NS.packageRelationships, 'Relationship').some(
        (item) =>
          !(except?.source === source && attr(item, 'Id') === except.id) &&
          attr(item, 'TargetMode') !== 'External' &&
          resolveTarget(source, attr(item, 'Target') ?? '') === target
      )
    )
      return true;
  }
  return false;
}

export function notesPart(parts: PartMap, slidePart: string): string | undefined {
  const relation = relationships(parts, slidePart).find(
    (item) => attr(item, 'Type') === relType + 'notesSlide'
  );
  return relation ? resolveTarget(slidePart, attr(relation, 'Target') ?? '') : undefined;
}
export function notesBody(parts: PartMap, name: string): XmlElement {
  const shape = elementsByNs(parseXml(requirePart(parts, name)), NS.presentation, 'sp').find(
    (item) => elementsByNs(item, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'body')
  );
  const body = shape && directChildren(shape, NS.presentation, 'txBody')[0];
  if (!body) throw new OfficeError('unsupportedFeature', 'Notes has no editable body placeholder.');
  return body;
}
function replaceParagraphs(
  parts: PartMap,
  name: string,
  body: XmlElement,
  text: string,
  fontSizeHundredths?: number
): void {
  const paragraphs = directChildren(body, NS.drawing, 'p');
  const data = requirePart(parts, name);
  const prefix = 'a';
  const paragraph = serializeParagraph(prefix, [
    { text, ...(fontSizeHundredths ? { fontSizeHundredths } : {}) }
  ]).replace('<a:p>', '<a:p xmlns:a="' + NS.drawing + '">');
  if (!paragraphs.length) append(parts, name, body, paragraph);
  else
    parts.set(
      name,
      applyBytePatches(data, [
        {
          start: paragraphs[0]!.start,
          end: paragraphs.at(-1)!.end,
          bytes: utf8Encode(paragraph)
        }
      ])
    );
}
/** Hide or show a slide during a show via `p:sld@show`. PowerPoint writes
 * `show="0"` to hide; any other value (or the attribute's absence) shows it. */
export function applySetSlideHidden(
  parts: PartMap,
  model: DocumentModel,
  command: SetSlideHiddenCommand
): PartMap {
  const target = slide(model, command.slideId);
  const data = requirePart(parts, target.partName);
  const root = parseXml(data);
  const existing = root.attrs.find((item) => item.localName === 'show' && !item.ns);
  if (existing) {
    parts.set(
      target.partName,
      applyBytePatches(data, [
        {
          start: existing.valueStart,
          end: existing.valueEnd,
          bytes: utf8Encode(command.hidden ? '0' : '1')
        }
      ])
    );
    return parts;
  }
  if (!command.hidden) return parts;
  // No show attribute yet: an absent attribute already means "shown", so only
  // hiding needs to write it. Insert before the opening tag's closing `>`,
  // expanding a self-closing `<p:sld/>` so the attribute stays inside it.
  const opening = utf8Decode(data.slice(root.start, root.openEnd));
  if (opening.endsWith('/>')) {
    parts.set(
      target.partName,
      applyBytePatches(data, [
        {
          start: root.start,
          end: root.end,
          bytes: utf8Encode(`${opening.slice(0, -2)} show="0"></${root.rawName}>`)
        }
      ])
    );
    return parts;
  }
  parts.set(
    target.partName,
    applyBytePatches(data, [
      { start: root.openEnd - 1, end: root.openEnd - 1, bytes: utf8Encode(' show="0"') }
    ])
  );
  return parts;
}
/** Override one slide's background via `p:sld/p:cSld/p:bg`. "inherit" removes
 * the override so the layout/master background shows again. */
export function applySetSlideBackground(
  parts: PartMap,
  model: DocumentModel,
  command: SetSlideBackgroundCommand
): PartMap {
  const target = slide(model, command.slideId);
  const data = requirePart(parts, target.partName);
  const root = parseXml(data);
  const cSld = directChildren(root, NS.presentation, 'cSld')[0];
  if (!cSld) throw new OfficeError('unsupportedFeature', 'Slide has no cSld container.');
  const existing = directChildren(cSld, NS.presentation, 'bg')[0];
  if (command.color === 'inherit') {
    if (!existing) return parts;
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ])
    );
    return parts;
  }
  const fill =
    command.color === 'transparent'
      ? '<a:noFill/>'
      : `<a:solidFill><a:srgbClr val="${command.color.slice(1).toUpperCase()}"/></a:solidFill>`;
  const fragment = `<p:bg xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}"><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>`;
  if (existing) {
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: utf8Encode(fragment) }
      ])
    );
    return parts;
  }
  // No background yet: p:bg is the first child of cSld, ahead of spTree.
  parts.set(
    target.partName,
    applyBytePatches(data, [
      { start: cSld.openEnd, end: cSld.openEnd, bytes: utf8Encode(fragment) }
    ])
  );
  return parts;
}

/** The slide's own footer shape, if it carries one: an sp whose nvPr placeholder
 *  is type "ftr". A layout/master footer is inherited rather than owned. */
function footerShape(tree: XmlElement): XmlElement | undefined {
  return directChildren(tree, NS.presentation, 'sp').find((sp) => {
    const nvPr = directChildren(sp, NS.presentation, 'nvSpPr')[0];
    return (
      nvPr !== undefined &&
      elementsByNs(nvPr, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'ftr')
    );
  });
}

/** Set or clear one slide's footer text. The footer is a bottom-centred text
 *  box on the slide itself, tagged with a type="ftr" placeholder so readers
 *  recognise it; an empty string removes it. Speaker notes live elsewhere. */
export function applySetSlideFooter(
  parts: PartMap,
  model: DocumentModel,
  command: SetSlideFooterCommand
): PartMap {
  const target = slide(model, command.slideId);
  const data = requirePart(parts, target.partName);
  const root = parseXml(data);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Shape tree is missing.');
  const existing = footerShape(tree);
  if (!command.text.trim()) {
    if (!existing) return parts;
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ])
    );
    return parts;
  }
  const presentation = parts.get(presentationName);
  const sldSz = presentation
    ? elementsByNs(parseXml(presentation), NS.presentation, 'sldSz')[0]
    : undefined;
  const pageCx = Number(sldSz ? attr(sldSz, 'cx') : 0) || 12192000;
  const pageCy = Number(sldSz ? attr(sldSz, 'cy') : 0) || 6858000;
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((node) => Number(attr(node, 'id')))
    ) + 1;
  const width = Math.round(pageCx * 0.9);
  const height = Math.round(pageCy * 0.06);
  const x = Math.round((pageCx - width) / 2);
  const y = Math.round(pageCy - height - pageCy * 0.02);
  const paragraphs = command.text
    .split('\n')
    .map(
      (line) =>
        `<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="zh-CN" sz="1000"><a:solidFill><a:srgbClr val="595959"/></a:solidFill></a:rPr><a:t xml:space="preserve">${esc(line)}</a:t></a:r></a:p>`
    )
    .join('');
  const shapeId = existing
    ? attr(elementsByNs(existing, NS.presentation, 'cNvPr')[0]!, 'id')
    : String(id);
  const fragment =
    `<p:sp xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}">` +
    `<p:nvSpPr><p:cNvPr id="${shapeId}" name="Footer ${shapeId}"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/>${paragraphs}</p:txBody>` +
    `</p:sp>`;
  parts.set(
    target.partName,
    applyBytePatches(data, [
      existing
        ? { start: existing.start, end: existing.end, bytes: utf8Encode(fragment) }
        : { start: tree.closeStart, end: tree.closeStart, bytes: utf8Encode(fragment) }
    ])
  );
  return parts;
}

/** The slide's own slide-number shape, if it carries one: an sp whose nvPr
 *  placeholder is type "sldNum". A layout/master number is inherited instead. */
function slideNumberShape(tree: XmlElement): XmlElement | undefined {
  return directChildren(tree, NS.presentation, 'sp').find((sp) => {
    const nvPr = directChildren(sp, NS.presentation, 'nvSpPr')[0];
    return (
      nvPr !== undefined &&
      elementsByNs(nvPr, NS.presentation, 'ph').some((ph) => attr(ph, 'type') === 'sldNum')
    );
  });
}

/** Show or hide one slide's own page number. The number is a bottom-right text
 *  box holding a slide-number field (a:fld type="slidenum"); PowerPoint renders
 *  its position at show time, so reordering slides keeps it correct. */
export function applySetSlideNumber(
  parts: PartMap,
  model: DocumentModel,
  command: SetSlideNumberCommand
): PartMap {
  const target = slide(model, command.slideId);
  const data = requirePart(parts, target.partName);
  const root = parseXml(data);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Shape tree is missing.');
  const existing = slideNumberShape(tree);
  if (!command.show) {
    if (!existing) return parts;
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ])
    );
    return parts;
  }
  if (existing) return parts;
  const presentation = parts.get(presentationName);
  const sldSz = presentation
    ? elementsByNs(parseXml(presentation), NS.presentation, 'sldSz')[0]
    : undefined;
  const pageCx = Number(sldSz ? attr(sldSz, 'cx') : 0) || 12192000;
  const pageCy = Number(sldSz ? attr(sldSz, 'cy') : 0) || 6858000;
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((node) => Number(attr(node, 'id')))
    ) + 1;
  const width = Math.round(pageCx * 0.12);
  const height = Math.round(pageCy * 0.06);
  const x = Math.round(pageCx - width - pageCx * 0.03);
  const y = Math.round(pageCy - height - pageCy * 0.02);
  // The field caches a placeholder value; the renderer substitutes the live
  // slide index, so the cached text is only what a non-rendering reader sees.
  const field =
    `<a:fld id="{${fieldId(id)}}" type="slidenum">` +
    `<a:rPr lang="zh-CN" sz="1200"><a:solidFill><a:srgbClr val="595959"/></a:solidFill></a:rPr>` +
    `<a:t>#</a:t></a:fld>`;
  const fragment =
    `<p:sp xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}">` +
    `<p:nvSpPr><p:cNvPr id="${id}" name="Slide Number ${id}"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/>` +
    `<a:p><a:pPr algn="r"/>${field}</a:p></p:txBody>` +
    `</p:sp>`;
  parts.set(
    target.partName,
    applyBytePatches(data, [
      { start: tree.closeStart, end: tree.closeStart, bytes: utf8Encode(fragment) }
    ])
  );
  return parts;
}

/** A stable GUID-shaped field id derived from the shape id. */
function fieldId(id: number): string {
  const hex = id.toString(16).toUpperCase().padStart(8, '0');
  return `${hex}-0000-0000-0000-000000000000`;
}

/** Effect child markup. push/wipe/cover carry a direction; the rest are empty. */
const TRANSITION_MARKUP: Record<Exclude<SetSlideTransitionCommand['effect'], 'none'>, string> = {
  fade: 'fade',
  push: 'push dir="u"',
  wipe: 'wipe dir="u"',
  cover: 'cover dir="u"',
  zoom: 'zoom',
  flip: 'flip',
  cut: 'cut'
};

/** Set or remove one slide's show transition. The transition is a direct child
 *  of p:sld that sits after p:cSld/p:clrMapOverride and before p:timing/p:extLst,
 *  so it is placed by that schema order rather than appended blindly. */
export function applySetSlideTransition(
  parts: PartMap,
  model: DocumentModel,
  command: SetSlideTransitionCommand
): PartMap {
  const target = slide(model, command.slideId);
  const data = requirePart(parts, target.partName);
  const root = parseXml(data);
  const existing = directChildren(root, NS.presentation, 'transition')[0];
  if (command.effect === 'none') {
    if (!existing) return parts;
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ])
    );
    return parts;
  }
  const prefix = root.prefix ? root.prefix + ':' : '';
  const effect = TRANSITION_MARKUP[command.effect];
  const dur =
    command.durationMs !== undefined
      ? `<${prefix}sldTransition dur="${Math.round(command.durationMs)}"/>`
      : '';
  const markup = `<${prefix}transition>${dur}<${prefix}${effect}/></${prefix}transition>`;
  if (existing) {
    parts.set(
      target.partName,
      applyBytePatches(data, [
        { start: existing.start, end: existing.end, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  // Insert before the first following sibling (p:timing / p:extLst); otherwise
  // just before the slide's close tag.
  const following = root.children.find(
    (child) =>
      child.kind === 'element' &&
      child.ns === NS.presentation &&
      ['timing', 'extLst'].includes(child.localName)
  );
  const at = following ? following.start : root.closeStart;
  parts.set(
    target.partName,
    applyBytePatches(data, [{ start: at, end: at, bytes: utf8Encode(markup) }])
  );
  return parts;
}
/** Attach or clear an external hyperlink on one element. The link lives on the
 *  element's a:cNvPr as a:hlinkClick pointing at an External relationship. An
 *  empty url removes both the hlinkClick and its relationship. */
export function applySetElementHyperlink(
  parts: PartMap,
  model: DocumentModel,
  command: SetElementHyperlinkCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  const node = nativeElement(parts, element);
  const cNvPr = elementsByNs(node, NS.presentation, 'cNvPr')[0];
  if (!cNvPr) throw new OfficeError('unsupportedFeature', 'This element has no cNvPr to link.');
  const bytes = requirePart(parts, element.partName);
  const existing = directChildren(cNvPr, NS.drawing, 'hlinkClick')[0];
  if (command.url === '') {
    if (!existing) return parts;
    const rid = attr(existing, 'id', NS.relationships);
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ])
    );
    if (rid) {
      const relsData = parts.get(relsPath(element.partName));
      const rel = relsData
        ? elementsByNs(parseXml(relsData), NS.packageRelationships, 'Relationship').find(
            (item) => attr(item, 'Id') === rid
          )
        : undefined;
      if (rel) removeNodes(parts, relsPath(element.partName), [rel]);
    }
    return parts;
  }
  const rid = addExternalRelationship(parts, element.partName, command.url);
  // Re-parse because the relationship append may have rewritten parts above.
  const fresh = parseXml(requirePart(parts, element.partName));
  const freshCNvPr = elementsByNs(nativeElement(parts, element), NS.presentation, 'cNvPr')[0]!;
  const nsPrefix = (ns: string, fallback: string) => {
    const match = fresh.attrs.find(
      (item) => item.value === ns && item.rawName.startsWith('xmlns:')
    );
    return match ? match.rawName.slice(6) : fallback;
  };
  // a:hlinkClick lives in the DrawingML namespace, not the presentation one.
  const a = nsPrefix(NS.drawing, 'a');
  const r = nsPrefix(NS.relationships, 'r');
  const markup = `<${a}:hlinkClick ${r}:id="${rid}"/>`;
  if (existing) {
    parts.set(
      element.partName,
      applyBytePatches(requirePart(parts, element.partName), [
        { start: existing.start, end: existing.end, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  const current = requirePart(parts, element.partName);
  if (freshCNvPr.openEnd === freshCNvPr.end) {
    // Self-closing <p:cNvPr/>: expand it so the hlinkClick lands inside.
    const opening = utf8Decode(current.slice(freshCNvPr.start, freshCNvPr.openEnd));
    const expanded = `${opening.slice(0, -2)}>${markup}</${freshCNvPr.rawName}>`;
    parts.set(
      element.partName,
      applyBytePatches(current, [
        { start: freshCNvPr.start, end: freshCNvPr.end, bytes: utf8Encode(expanded) }
      ])
    );
    return parts;
  }
  parts.set(
    element.partName,
    applyBytePatches(current, [
      { start: freshCNvPr.openEnd, end: freshCNvPr.openEnd, bytes: utf8Encode(markup) }
    ])
  );
  return parts;
}
export function applySetNotes(
  parts: PartMap,
  model: DocumentModel,
  command: SetNotesCommand
): PartMap {
  const target = slide(model, command.slideId);
  let name = notesPart(parts, target.partName);
  if (!name) {
    name = nextPart(parts, 'ppt/notesSlides/notesSlide', '.xml');
    parts.set(
      name,
      utf8Encode(
        '<p:notes xmlns:p="' +
          NS.presentation +
          '" xmlns:a="' +
          NS.drawing +
          '"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp></p:spTree></p:cSld></p:notes>'
      )
    );
    addRelationship(parts, target.partName, name, 'notesSlide');
    addRelationship(parts, name, target.partName, 'slide');
    contentType(
      parts,
      name,
      'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml'
    );
  }
  replaceParagraphs(parts, name, notesBody(parts, name), command.text);
  return parts;
}

/** Put the brand mark on every slide master. A later apply replaces the previous mark. */
export function applyBrandMark(parts: PartMap, bytes: Uint8Array): void {
  const png =
    bytes.length >= 24 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const jpeg =
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes.at(-2) === 255 &&
    bytes.at(-1) === 217;
  if (!png && !jpeg)
    throw new OfficeError('unsupportedFeature', 'Only native PNG/JPEG images are accepted.');
  const media = nextPart(parts, 'ppt/media/image', png ? '.png' : '.jpeg');
  parts.set(media, bytes);
  contentType(parts, media, png ? 'image/png' : 'image/jpeg');
  const presentation = parts.get(presentationName);
  const sldSz = presentation
    ? elementsByNs(parseXml(presentation), NS.presentation, 'sldSz')[0]
    : undefined;
  const pageCx = Number(sldSz ? attr(sldSz, 'cx') : 0) || 12192000;
  const pageCy = Number(sldSz ? attr(sldSz, 'cy') : 0) || 6858000;
  const cx = Math.round(pageCx * 0.14);
  const cy = Math.round(pageCy * 0.08);
  const x = Math.round(pageCx - cx - pageCx * 0.04);
  const y = Math.round(pageCy * 0.04);
  let placed = 0;
  for (const name of [...parts.keys()]) {
    if (!/^ppt\/slideMasters\/[^/]+\.xml$/.test(name)) continue;
    const existing = elementsByNs(
      parseXml(requirePart(parts, name)),
      NS.presentation,
      'pic'
    ).filter((pic) =>
      elementsByNs(pic, NS.presentation, 'cNvPr').some((node) => attr(node, 'name') === 'BrandMark')
    );
    removeNodes(parts, name, existing);
    const root = parseXml(requirePart(parts, name));
    const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
    if (!tree) throw new OfficeError('packageInvalid', 'Slide master has no shape tree.');
    const rid = addRelationship(parts, name, media, 'image');
    const id =
      Math.max(
        1,
        ...elementsByNs(root, NS.presentation, 'cNvPr').map((item) => Number(attr(item, 'id') ?? 0))
      ) + 1;
    append(
      parts,
      name,
      tree,
      '<p:pic xmlns:p="' +
        NS.presentation +
        '" xmlns:a="' +
        NS.drawing +
        '" xmlns:r="' +
        NS.relationships +
        '"><p:nvPicPr><p:cNvPr id="' +
        id +
        '" name="BrandMark"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="' +
        rid +
        '"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="' +
        x +
        '" y="' +
        y +
        '"/><a:ext cx="' +
        cx +
        '" cy="' +
        cy +
        '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
    );
    placed += 1;
  }
  if (placed === 0) throw new OfficeError('packageInvalid', 'Presentation has no slide master.');
}

export function applyInsertImage(
  parts: PartMap,
  model: DocumentModel,
  command: InsertImageCommand,
  host: KernelHost
): PartMap {
  const target = slide(model, command.slideId);
  if (!host.asset)
    throw new OfficeError('permissionDenied', 'Host has not authorized the image asset.');
  const bytes = host.asset(command.assetId);
  const png =
    bytes.length >= 24 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const jpeg =
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes.at(-2) === 255 &&
    bytes.at(-1) === 217;
  if (!png && !jpeg)
    throw new OfficeError('unsupportedFeature', 'Only native PNG/JPEG images are accepted.');
  const media = nextPart(parts, 'ppt/media/image', png ? '.png' : '.jpeg');
  parts.set(media, bytes);
  const rid = addRelationship(parts, target.partName, media, 'image');
  const root = parseXml(requirePart(parts, target.partName));
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Slide has no shape tree.');
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((item) => Number(attr(item, 'id')))
    ) + 1;
  const slot =
    command.xEmu === undefined ? slideLayoutMedia(parts, target.partName, 'pic') : undefined;
  if (command.xEmu === undefined && command.requirePlaceholder && !slot)
    throw new OfficeError('operationInvalid', '这页没有图片占位符，需要给出位置和大小。');
  const frame = {
    x: command.xEmu ?? slot?.x ?? Math.round(model.pageWidthEmu * 0.125),
    y: command.yEmu ?? slot?.y ?? Math.round(model.pageHeightEmu * 0.24),
    cx: command.cxEmu ?? slot?.cx ?? Math.round(model.pageWidthEmu * 0.5),
    cy: command.cyEmu ?? slot?.cy ?? Math.round(model.pageHeightEmu * 0.5)
  };
  const { x, y, cx, cy, crop } = command.picture
    ? placePicture(bytes, frame, command.picture)
    : { ...frame, crop: slot?.crop };
  const geom = slot && /^[A-Za-z0-9]+$/.test(slot.geom) ? slot.geom : 'rect';
  const mark = slot && /^\d+$/.test(slot.idx) ? `<p:ph type="pic" idx="${slot.idx}"/>` : '';
  const fragment =
    '<p:pic xmlns:p="' +
    NS.presentation +
    '" xmlns:a="' +
    NS.drawing +
    '" xmlns:r="' +
    NS.relationships +
    '"><p:nvPicPr><p:cNvPr id="' +
    id +
    '" name="' +
    esc(command.name ?? 'Picture ' + id) +
    '"/><p:cNvPicPr/><p:nvPr>' +
    mark +
    '</p:nvPr></p:nvPicPr><p:blipFill><a:blip r:embed="' +
    rid +
    '"/>' +
    srcRectXml(crop) +
    '<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="' +
    x +
    '" y="' +
    y +
    '"/><a:ext cx="' +
    cx +
    '" cy="' +
    cy +
    '"/></a:xfrm><a:prstGeom prst="' +
    geom +
    '"><a:avLst/></a:prstGeom></p:spPr></p:pic>';
  const firstShape = command.picture?.behindText
    ? directChildren(tree, NS.presentation, 'sp')[0]
    : undefined;
  if (firstShape) {
    parts.set(
      target.partName,
      applyBytePatches(requirePart(parts, target.partName), [
        { start: firstShape.start, end: firstShape.start, bytes: utf8Encode(fragment) }
      ])
    );
  } else {
    append(parts, target.partName, tree, fragment);
  }
  contentType(parts, media, png ? 'image/png' : 'image/jpeg');
  return parts;
}

const chartFormula = (column: number, start: number, end: number) =>
  `Sheet1!$${chartColumnName(column)}$${start}:$${chartColumnName(column)}$${end}`;
const chartStringCache = (values: string[]) =>
  `<c:strCache><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${esc(value)}</c:v></c:pt>`).join('')}</c:strCache>`;
const chartNumberCache = (values: number[]) =>
  `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join('')}</c:numCache>`;

function chartSeriesXml(
  categories: string[],
  series: OfficeChartSeries[],
  kind: OfficeChartKind,
  highlightCategory?: string
): string {
  const slots = ['accent1', 'accent3', 'accent4', 'accent5', 'accent6', 'accent2'];
  return series
    .map((item, index) => {
      const pointFill = (point: number, slot: string) =>
        `<c:dPt><c:idx val="${point}"/><c:spPr><a:solidFill><a:schemeClr val="${slot}"/></a:solidFill></c:spPr></c:dPt>`;
      const points =
        highlightCategory !== undefined
          ? pointFill(categories.indexOf(highlightCategory), 'accent1')
          : kind === 'pie' || kind === 'doughnut'
            ? categories.map((_, point) => pointFill(point, slots[point % slots.length]!)).join('')
            : '';
      const seriesFill = highlightCategory !== undefined ? 'accent4' : slots[index % slots.length];
      // Make signed bars explicit. Impress can paint cached negative points as positive
      // when a series with a theme fill omits invertIfNegative.
      const signedBars = kind === 'bar' || kind === 'column' ? '<c:invertIfNegative val="0"/>' : '';
      return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:strRef><c:f>Sheet1!$${chartColumnName(index + 1)}$1</c:f>${chartStringCache([item.name])}</c:strRef></c:tx><c:spPr><a:solidFill><a:schemeClr val="${seriesFill}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>${signedBars}${points}<c:cat><c:strRef><c:f>${chartFormula(0, 2, categories.length + 1)}</c:f>${chartStringCache(categories)}</c:strRef></c:cat><c:val><c:numRef><c:f>${chartFormula(index + 1, 2, categories.length + 1)}</c:f>${chartNumberCache(item.values)}</c:numRef></c:val></c:ser>`;
    })
    .join('');
}

function packagedChartStyle(parts: PartMap): number {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/theme\/theme\d+\.xml$/.test(name)) continue;
    const themeName = attr(parseXml(bytes), 'name');
    if (themeName) return officeChartStyle(themeName);
  }
  return 10;
}

const chartWorkbookPrefix = 'ppt/embeddings/KeeCoChartData';

function chartWorkbookSource(parts: PartMap, chart: string) {
  const xml = parts.get(chart);
  if (!xml) return;
  const external = directChildren(parseXml(xml), NS.chart, 'externalData')[0];
  const id = external && attr(external, 'id', NS.relationships);
  if (!id) return;
  const relation = relationships(parts, chart).find(
    (item) =>
      attr(item, 'Id') === id &&
      attr(item, 'TargetMode') !== 'External' &&
      attr(item, 'Type') === relType + 'package'
  );
  const target = relation?.attrs.find((a) => a.rawName === 'Target');
  if (!target) return;
  const part = resolveTarget(chart, target.value);
  if (part.startsWith(chartWorkbookPrefix) && part.endsWith('.xlsx') && parts.has(part))
    return { part, id, target };
}

function chartXml(
  kind: OfficeChartKind,
  title: string | undefined,
  categories: string[],
  series: OfficeChartSeries[],
  style = 10,
  highlightCategory?: string,
  showLegend?: boolean,
  fullBriefing = false
): Uint8Array {
  const body = chartSeriesXml(categories, series, kind, highlightCategory);
  const axis =
    kind === 'pie' || kind === 'doughnut'
      ? ''
      : '<c:axId val="184422312"/><c:axId val="184424376"/>';
  const valueLabels = compactBarLabels(kind, series)
    ? '<c:dLbls><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/></c:dLbls>'
    : '';
  const plot =
    kind === 'column' || kind === 'bar'
      ? `<c:barChart><c:barDir val="${kind === 'column' ? 'col' : 'bar'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${body}${valueLabels}<c:gapWidth val="90"/>${axis}</c:barChart>`
      : kind === 'line'
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}<c:marker val="1"/>${axis}</c:lineChart>`
        : kind === 'area'
          ? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}${axis}</c:areaChart>`
          : kind === 'doughnut'
            ? `<c:doughnutChart><c:varyColors val="1"/>${body}<c:holeSize val="58"/><c:firstSliceAng val="270"/></c:doughnutChart>`
            : `<c:pieChart><c:varyColors val="1"/>${body}<c:firstSliceAng val="270"/></c:pieChart>`;
  const directLabels = fullBriefing && valueLabels !== '';
  const grid = directLabels ? '' : '<c:majorGridlines/>';
  const ticks = directLabels ? '<c:majorTickMark val="none"/><c:minorTickMark val="none"/>' : '';
  const labelSize =
    directLabels && categories.length <= 5 && categories.every((item) => item.length <= 8)
      ? ' sz="1200"'
      : '';
  const axes =
    kind === 'pie' || kind === 'doughnut'
      ? ''
      : `<c:catAx><c:axId val="184422312"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${ticks}<c:tickLblPos val="low"/><c:crossAx val="184424376"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx><c:valAx><c:axId val="184424376"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>${grid}<c:numFmt formatCode="General" sourceLinked="1"/>${ticks}<c:tickLblPos val="nextTo"/><c:crossAx val="184422312"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
  const titleXml = title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1800" b="1"><a:solidFill><a:schemeClr val="dk1"/></a:solidFill></a:rPr><a:t>${esc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : '';
  // An explicit showLegend wins; otherwise multi-series and pie/doughnut charts
  // get a legend by default.
  const legendVisible = showLegend ?? (series.length > 1 || kind === 'pie' || kind === 'doughnut');
  const legend = legendVisible
    ? '<c:legend><c:legendPos val="b"/><c:layout/><c:overlay val="0"/></c:legend>'
    : '';
  return utf8Encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="${NS.chart}" xmlns:a="${NS.drawing}" xmlns:r="${NS.relationships}"><c:date1904 val="0"/><c:lang val="zh-CN"/><c:roundedCorners val="0"/><c:style val="${style}"/><c:chart>${titleXml}<c:autoTitleDeleted val="${title ? 0 : 1}"/><c:plotArea><c:layout/>${plot}${axes}<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/><c:showDLblsOverMax val="0"/></c:chart><c:spPr><a:solidFill><a:schemeClr val="lt2"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr${labelSize}><a:solidFill><a:schemeClr val="dk1"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr><c:printSettings><c:headerFooter/><c:pageMargins b="0.75" l="0.7" r="0.7" t="0.75" header="0.3" footer="0.3"/><c:pageSetup/></c:printSettings></c:chartSpace>`
  );
}

export function attachTemplateChartWorkbook(
  parts: PartMap,
  part: string,
  categories: string[],
  series: OfficeChartSeries[],
  reusable?: { part: string; id: string }
): void {
  const workbook = reusable?.part ?? nextPart(parts, chartWorkbookPrefix, '.xlsx');
  const id = reusable?.id ?? addRelationship(parts, part, workbook, 'package');
  parts.set(workbook, chartWorkbook(categories, series));
  contentType(parts, workbook, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const data = requirePart(parts, part);
  const chart = parseXml(data);
  const offset = directChildren(chart, NS.chart, 'printSettings')[0]?.start ?? chart.closeStart;
  const externalData =
    '<c:externalData r:id="' + esc(id) + '"><c:autoUpdate val="0"/></c:externalData>';
  parts.set(
    part,
    applyBytePatches(data, [{ start: offset, end: offset, bytes: utf8Encode(externalData) }])
  );
}

function chartPartForElement(parts: PartMap, element: ElementModel): string {
  const frame = nativeElement(parts, element);
  const reference = elementsByNs(frame, NS.chart, 'chart')[0];
  const rid = reference && (attr(reference, 'id', NS.relationships) ?? attr(reference, 'id'));
  const relation =
    rid &&
    relationships(parts, element.partName).find(
      (item) => attr(item, 'Id') === rid && (attr(item, 'Type') ?? '').endsWith('/chart')
    );
  if (!relation) throw new OfficeError('targetMissing', 'Selected object is not a native chart.');
  return resolveTarget(element.partName, attr(relation, 'Target') ?? '');
}

export function chartData(parts: PartMap, element: ElementModel): DisplayChart | undefined {
  if (element.kind !== 'graphicFrame') return undefined;
  try {
    return parseChart(parseXml(requirePart(parts, chartPartForElement(parts, element))));
  } catch {
    return undefined;
  }
}

function srcRectXml(crop: string | undefined): string {
  if (!crop) return '';
  const pairs = crop.split(',');
  const keys = ['l', 't', 'r', 'b'];
  if (
    pairs.length !== 4 ||
    pairs.some((pair, index) => !new RegExp(`^${keys[index]}=\\d+$`).test(pair))
  )
    return '';
  return `<a:srcRect ${pairs.map((pair) => pair.replace('=', '="') + '"').join(' ')}/>`;
}

export function applyInsertChart(
  parts: PartMap,
  model: DocumentModel,
  command: InsertChartCommand
): PartMap {
  const target = slide(model, command.slideId);
  const slot =
    command.xEmu === undefined
      ? dataMediaSlot(parts, target.partName, 'chart', command.sharePlaceholder)
      : undefined;
  if (command.xEmu === undefined && !slot)
    throw new OfficeError('operationInvalid', '这页没有图表占位符，需要给出位置和大小。');
  const x = command.xEmu ?? slot!.x;
  const y = command.yEmu ?? slot!.y;
  const cx = command.cxEmu ?? slot!.cx;
  const cy = command.cyEmu ?? slot!.cy;
  chartLayout(
    cx / 9525,
    cy / 9525,
    command.chartType,
    command.title,
    command.categories,
    command.series,
    undefined,
    undefined,
    chartAxisScale(command.series.flatMap((series) => series.values))
  );
  const part = nextPart(parts, 'ppt/charts/chart', '.xml');
  parts.set(
    part,
    chartXml(
      command.chartType,
      command.title,
      command.categories,
      command.series,
      packagedChartStyle(parts),
      command.highlightCategory,
      command.showLegend,
      !!slot &&
        !command.sharePlaceholder &&
        cx > model.pageWidthEmu * 0.75 &&
        usesBriefingTheme(parts)
    )
  );
  contentType(parts, part, 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml');
  const rid = addRelationship(parts, target.partName, part, 'chart');
  const bytes = requirePart(parts, target.partName);
  const root = parseXml(bytes);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Slide has no shape tree.');
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((item) => Number(attr(item, 'id')))
    ) + 1;
  const chartMark = slot && /^\d+$/.test(slot.idx) ? `<p:ph type="chart" idx="${slot.idx}"/>` : '';
  const fragment = `<p:graphicFrame xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}" xmlns:r="${NS.relationships}" xmlns:c="${NS.chart}"><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Chart ${id}"/><p:cNvGraphicFramePr/><p:nvPr>${chartMark}</p:nvPr></p:nvGraphicFramePr><p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="${NS.chart}"><c:chart r:id="${rid}"/></a:graphicData></a:graphic></p:graphicFrame>`;
  parts.set(
    target.partName,
    applyBytePatches(bytes, [
      {
        start: tree.closeStart,
        end: tree.closeStart,
        bytes: utf8Encode(fragment)
      }
    ])
  );
  return parts;
}

export function applySetChartData(
  parts: PartMap,
  model: DocumentModel,
  command: SetChartDataCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  chartLayout(
    element.cxEmu / 9525,
    element.cyEmu / 9525,
    command.chartType,
    command.title,
    command.categories,
    command.series,
    undefined,
    undefined,
    chartAxisScale(command.series.flatMap((series) => series.values))
  );
  const part = chartPartForElement(parts, element);
  const previousChart = parseXml(requirePart(parts, part));
  const previous = parseChart(previousChart);
  const previousHighlight = previous?.highlightCategory;
  const retained =
    previousHighlight &&
    command.series.length === 1 &&
    ['bar', 'column'].includes(command.chartType) &&
    command.categories.filter((value) => value === previousHighlight).length === 1
      ? previousHighlight
      : undefined;
  const source = chartWorkbookSource(parts, part);
  // Compare the actual bytes with the original chart data before writing.
  // An imported book or a book edited in Excel may contain formulas or extra sheets.
  const templateSource =
    source &&
    previous &&
    fitsChartWorkbook(previous.categories.length, previous.series.length) &&
    bytesEqual(
      requirePart(parts, source.part),
      chartWorkbook(previous.categories, previous.series)
    );
  if (directChildren(previousChart, NS.chart, 'externalData').length && !templateSource) {
    throw new OfficeError(
      'unsupportedFeature',
      '此图表关联的工作簿无法安全更新。请在 PowerPoint 中使用“编辑数据”修改图表。'
    );
  }
  parts.set(
    part,
    chartXml(
      command.chartType,
      command.title,
      command.categories,
      command.series,
      packagedChartStyle(parts),
      command.highlightCategory ?? retained,
      command.showLegend
    )
  );
  if (templateSource) {
    const shared = hasIncoming(parts, source.part, { source: part, id: source.id });
    attachTemplateChartWorkbook(
      parts,
      part,
      command.categories,
      command.series,
      shared ? undefined : source
    );
  }
  return parts;
}

export function nativeElement(parts: PartMap, element: ElementModel): XmlElement {
  const root = parseXml(requirePart(parts, element.partName));
  const candidates = ['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp']
    .flatMap((kind) => elementsByNs(root, NS.presentation, kind))
    .filter((shape) => {
      const property = elementsByNs(shape, NS.presentation, 'cNvPr')[0];
      return (
        property &&
        attr(property, 'id') === element.sourceId &&
        attr(property, 'name') === element.name
      );
    });
  if (candidates.length !== 1)
    throw new OfficeError('targetMissing', 'Element identity is missing or ambiguous.');
  return candidates[0]!;
}
export function applySetTransform(
  parts: PartMap,
  model: DocumentModel,
  command: SetTransformCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  const shape = nativeElement(parts, element);
  const xfrm =
    elementsByNs(shape, NS.drawing, 'xfrm')[0] ?? elementsByNs(shape, NS.presentation, 'xfrm')[0];
  const off = xfrm && directChildren(xfrm, NS.drawing, 'off')[0],
    ext = xfrm && directChildren(xfrm, NS.drawing, 'ext')[0];
  if (!off || !ext)
    throw new OfficeError('unsupportedFeature', 'Element has no explicit transform.');
  const pairs: Array<[XmlElement, string, number]> = [
    [off, 'x', command.xEmu],
    [off, 'y', command.yEmu],
    [ext, 'cx', command.cxEmu],
    [ext, 'cy', command.cyEmu]
  ];
  const table = elementsByNs(shape, NS.drawing, 'tbl')[0];
  if (table) pairs.push(...tableSizeAttributes(table, command.cxEmu, command.cyEmu));
  let bytes = applyBytePatches(
    requirePart(parts, element.partName),
    pairs.map(([node, name, value]) => {
      const attribute = node.attrs.find((item) => item.localName === name);
      if (!attribute) throw new OfficeError('unsupportedFeature', 'Incomplete transform.');
      return {
        start: attribute.valueStart,
        end: attribute.valueEnd,
        bytes: utf8Encode(String(value))
      };
    })
  );
  // Rotation and flips live on xfrm@rot/@flipH/@flipV; only the requested
  // orientation attribute is written so the others stay as stored. rot="0" and
  // flip="0" are the OOXML no-op values, used to clear.
  const orientation = new Map<string, string>();
  if (command.rotationDeg !== undefined)
    orientation.set('rot', String(Math.round(command.rotationDeg * 60000)));
  if (command.flipH !== undefined) orientation.set('flipH', command.flipH ? '1' : '0');
  if (command.flipV !== undefined) orientation.set('flipV', command.flipV ? '1' : '0');
  if (orientation.size) bytes = patchXfrmOrientation(bytes, xfrm!, orientation);
  parts.set(element.partName, bytes);
  return parts;
}

/** Adjust a picture's brightness and contrast with a:blip/a:lum. Both are
 *  percent offsets in -100..100; 0/0 removes the node so the source renders
 *  untouched. a:lum sits inside a:blip before a:extLst. */
export function applySetPictureLum(
  parts: PartMap,
  model: DocumentModel,
  command: SetPictureLumCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'picture')
    throw new OfficeError('targetMissing', 'Only pictures accept a brightness adjustment.');
  const node = nativeElement(parts, element);
  const blip = elementsByNs(node, NS.drawing, 'blip')[0];
  if (!blip) throw new OfficeError('unsupportedFeature', 'Picture has no a:blip.');
  const bytes = requirePart(parts, element.partName);
  const existing = directChildren(blip, NS.drawing, 'lum')[0];
  const brightness = Math.round(command.brightness * 1000);
  const contrast = Math.round(command.contrast * 1000);
  if (brightness === 0 && contrast === 0) {
    if (existing) removeNodes(parts, element.partName, [existing]);
    return parts;
  }
  const markup = `<a:lum bright="${brightness}" contrast="${contrast}"/>`;
  if (existing) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: existing.start, end: existing.end, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  // a:lum precedes a:extLst and follows the blip's fill/alpha children; insert
  // right before a:extLst when present, otherwise inside the blip. A
  // self-closing <a:blip .../> has no interior, so expand it first.
  const ext = directChildren(blip, NS.drawing, 'extLst')[0];
  const opening = utf8Decode(bytes.slice(blip.start, blip.openEnd));
  if (opening.endsWith('/>')) {
    const expanded = `${opening.slice(0, -2)}>${markup}</${blip.rawName}>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: blip.start, end: blip.end, bytes: utf8Encode(expanded) }])
    );
    return parts;
  }
  const at = ext ? ext.start : blip.closeStart;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: at, end: at, bytes: utf8Encode(markup) }])
  );
  return parts;
}

/** Swap a shape's a:prstGeom@prst. The frame, fill, line and text body stay; the
 *  old adjustments (avLst) are dropped because they are shape-specific. A shape
 *  drawn from a custom geometry (a:custGeom) is rejected: it has no preset. */
export function applySetShapePreset(
  parts: PartMap,
  model: DocumentModel,
  command: SetShapePresetCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape')
    throw new OfficeError('targetMissing', 'Only shapes accept a preset change.');
  const node = nativeElement(parts, element);
  const spPr = directChildren(node, NS.presentation, 'spPr')[0];
  const prstGeom = spPr && directChildren(spPr, NS.drawing, 'prstGeom')[0];
  if (!prstGeom) throw new OfficeError('unsupportedFeature', 'Shape has no preset geometry.');
  const bytes = requirePart(parts, element.partName);
  let patched = patchElementAttributes(bytes, prstGeom, { prst: command.preset });
  // Re-parse so the avLst offsets are relative to the patched bytes.
  const fresh = directChildren(parseXml(patched), NS.presentation, 'spPr')[0];
  const freshGeom = fresh && directChildren(fresh, NS.drawing, 'prstGeom')[0];
  const avLst = freshGeom && directChildren(freshGeom, NS.drawing, 'avLst')[0];
  if (avLst) {
    patched = applyBytePatches(patched, [
      { start: avLst.start, end: avLst.end, bytes: utf8Encode('<a:avLst/>') }
    ]);
  }
  parts.set(element.partName, patched);
  return parts;
}

/** Fade a picture with a:blip/a:alphaModFix@amt. The attribute is the remaining
 *  opacity in 1/1000 percent, so a 25% transparency writes amt="75000". A 0
 *  transparency removes the node. alphaModFix follows a:lum and precedes
 *  a:extLst inside the blip. */
export function applySetPictureTransparency(
  parts: PartMap,
  model: DocumentModel,
  command: SetPictureTransparencyCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'picture')
    throw new OfficeError('targetMissing', 'Only pictures accept a transparency change.');
  const node = nativeElement(parts, element);
  const blip = elementsByNs(node, NS.drawing, 'blip')[0];
  if (!blip) throw new OfficeError('unsupportedFeature', 'Picture has no a:blip.');
  const bytes = requirePart(parts, element.partName);
  const existing = directChildren(blip, NS.drawing, 'alphaModFix')[0];
  if (command.transparency === 0) {
    if (existing) removeNodes(parts, element.partName, [existing]);
    return parts;
  }
  // amt is the remaining opacity: 100% transparency leaves 0.
  const amt = Math.round((100 - command.transparency) * 1000);
  const markup = `<a:alphaModFix amt="${amt}"/>`;
  if (existing) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: existing.start, end: existing.end, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  // alphaModFix precedes a:grayscl and a:lum in CT_BlipEffects, so insert before
  // whichever of those follows; otherwise just inside the blip. A self-closing
  // <a:blip .../> has no interior, so expand it first.
  const following =
    directChildren(blip, NS.drawing, 'grayscl')[0] ??
    directChildren(blip, NS.drawing, 'lum')[0] ??
    directChildren(blip, NS.drawing, 'extLst')[0];
  const opening = utf8Decode(bytes.slice(blip.start, blip.openEnd));
  if (opening.endsWith('/>')) {
    const expanded = `${opening.slice(0, -2)}>${markup}</${blip.rawName}>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: blip.start, end: blip.end, bytes: utf8Encode(expanded) }])
    );
    return parts;
  }
  const at = following ? following.start : blip.closeStart;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: at, end: at, bytes: utf8Encode(markup) }])
  );
  return parts;
}

/** Toggle a picture's a:blip/a:grayscl. The node carries no attributes; false
 *  removes it so the source renders in colour. grayscl sits between
 *  a:alphaModFix and a:lum inside the blip. */
export function applySetPictureGrayscale(
  parts: PartMap,
  model: DocumentModel,
  command: SetPictureGrayscaleCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'picture')
    throw new OfficeError('targetMissing', 'Only pictures accept a grayscale change.');
  const node = nativeElement(parts, element);
  const blip = elementsByNs(node, NS.drawing, 'blip')[0];
  if (!blip) throw new OfficeError('unsupportedFeature', 'Picture has no a:blip.');
  const bytes = requirePart(parts, element.partName);
  const existing = directChildren(blip, NS.drawing, 'grayscl')[0];
  if (!command.grayscale) {
    if (existing) removeNodes(parts, element.partName, [existing]);
    return parts;
  }
  if (existing) return parts;
  const markup = '<a:grayscl/>';
  // grayscl follows a:alphaModFix and precedes a:lum/extLst.
  const following =
    directChildren(blip, NS.drawing, 'lum')[0] ?? directChildren(blip, NS.drawing, 'extLst')[0];
  const opening = utf8Decode(bytes.slice(blip.start, blip.openEnd));
  if (opening.endsWith('/>')) {
    const expanded = `${opening.slice(0, -2)}>${markup}</${blip.rawName}>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: blip.start, end: blip.end, bytes: utf8Encode(expanded) }])
    );
    return parts;
  }
  const at = following ? following.start : blip.closeStart;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: at, end: at, bytes: utf8Encode(markup) }])
  );
  return parts;
}

/** Add or replace xfrm orientation attributes (rot/flipH/flipV) while leaving
 * the element's other attributes untouched. */
function patchXfrmOrientation(
  bytes: Uint8Array,
  xfrm: XmlElement,
  values: Map<string, string>
): Uint8Array {
  const opening = utf8Decode(bytes.slice(xfrm.start, xfrm.openEnd));
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const [name, value] of values) {
    const attribute = xfrm.attrs.find((item) => item.localName === name);
    if (attribute)
      patches.push({
        start: attribute.valueStart,
        end: attribute.valueEnd,
        bytes: utf8Encode(value)
      });
    else {
      const at = xfrm.openEnd - (opening.endsWith('/>') ? 2 : 1);
      patches.push({ start: at, end: at, bytes: utf8Encode(` ${name}="${value}"`) });
    }
  }
  return applyBytePatches(bytes, patches);
}
/** Crop a picture by writing a:srcRect edge insets. The picture frame keeps its
 *  geometry; the source is trimmed so the remaining rectangle fills the frame.
 *  An all-zero crop removes the element. */
export function applySetPictureCrop(
  parts: PartMap,
  model: DocumentModel,
  command: SetPictureCropCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'picture')
    throw new OfficeError('targetMissing', 'Only pictures can be cropped.');
  const node = nativeElement(parts, element);
  const blipFill = elementsByNs(node, NS.presentation, 'blipFill')[0];
  if (!blipFill) throw new OfficeError('unsupportedFeature', 'Picture has no blipFill.');
  const { left, top, right, bottom } = command.crop;
  // OOXML stores crop as 1/100000 of a percent; srcRect trims the source edges.
  const units = (percent: number) => Math.round(percent * 1000);
  const empty = left === 0 && top === 0 && right === 0 && bottom === 0;
  const existing = directChildren(blipFill, NS.drawing, 'srcRect')[0];
  const bytes = requirePart(parts, element.partName);
  if (empty) {
    if (existing) removeNodes(parts, element.partName, [existing]);
    return parts;
  }
  const attrs = `l="${units(left)}" t="${units(top)}" r="${units(right)}" b="${units(bottom)}"`;
  const markup = `<a:srcRect ${attrs}/>`;
  if (existing) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: existing.start, end: existing.end, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  // srcRect sits inside blipFill after a:blip and before a:stretch. Insert right
  // after the blip element when present, otherwise at the container's open end.
  const blip = directChildren(blipFill, NS.drawing, 'blip')[0];
  const at = blip ? blip.end : blipFill.openEnd;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: at, end: at, bytes: utf8Encode(markup) }])
  );
  return parts;
}
/** Flow a shape's text into N columns via a:bodyPr@numCol/@spcCol. numCol="1"
 *  is the OOXML default single column; spcCol is only meaningful with >1. */
export function applySetTextColumns(
  parts: PartMap,
  model: DocumentModel,
  command: SetTextColumnsCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape' || element.parentId)
    throw new OfficeError('unsupportedFeature', 'Column layout requires an ungrouped shape.');
  const node = nativeElement(parts, element);
  const body = elementsByNs(node, NS.presentation, 'txBody')[0];
  const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
  if (!body || !bodyPr)
    throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
  const values: Record<string, string> = { numCol: String(command.count) };
  if (command.count > 1 && command.spacingEmu !== undefined)
    values.spcCol = String(command.spacingEmu);
  parts.set(
    element.partName,
    patchElementAttributes(requirePart(parts, element.partName), bodyPr, values)
  );
  return parts;
}
/** Set a:bodyPr@vert; 'horz' removes the attribute so the body falls back to the
 *  OOXML default horizontal flow. */
export function applySetTextDirection(
  parts: PartMap,
  model: DocumentModel,
  command: SetTextDirectionCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape' || element.parentId)
    throw new OfficeError('unsupportedFeature', 'Text direction requires an ungrouped shape.');
  const node = nativeElement(parts, element);
  const body = elementsByNs(node, NS.presentation, 'txBody')[0];
  const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
  if (!body || !bodyPr)
    throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
  const bytes = requirePart(parts, element.partName);
  if (command.direction === 'horz') {
    parts.set(element.partName, removeAttributes(bytes, bodyPr, ['vert']));
    return parts;
  }
  parts.set(element.partName, patchElementAttributes(bytes, bodyPr, { vert: command.direction }));
  return parts;
}
/** Strip the named unprefixed attributes from an element's opening tag. */
function removeAttributes(bytes: Uint8Array, node: XmlElement, names: string[]): Uint8Array {
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const name of names) {
    const attribute = node.attrs.find(
      (item) => !item.rawName.includes(':') && item.localName === name
    );
    if (!attribute) continue;
    // valueStart points at the first value char; the name precedes `="` and the
    // closing quote follows valueEnd. Remove the leading space too.
    const nameStart = attribute.valueStart - attribute.rawName.length - 2;
    const attrEnd = attribute.valueEnd + 1;
    const start =
      nameStart > node.start && bytes[nameStart - 1] === 0x20 ? nameStart - 1 : nameStart;
    patches.push({ start, end: attrEnd, bytes: new Uint8Array() });
  }
  return applyBytePatches(bytes, patches);
}
/** Patch attributes on an already-parsed element without re-parsing the part. */
function patchElementAttributes(
  bytes: Uint8Array,
  node: XmlElement,
  values: Record<string, string>
): Uint8Array {
  const opening = utf8Decode(bytes.slice(node.start, node.openEnd));
  const patches = Object.entries(values).map(([key, value]) => {
    const existing = node.attrs.find(
      (item) => !item.rawName.includes(':') && item.localName === key
    );
    return existing
      ? { start: existing.valueStart, end: existing.valueEnd, bytes: utf8Encode(value) }
      : {
          start: node.openEnd - (opening.endsWith('/>') ? 2 : 1),
          end: node.openEnd - (opening.endsWith('/>') ? 2 : 1),
          bytes: utf8Encode(` ${key}="${value}"`)
        };
  });
  const merged = new Map<string, (typeof patches)[number]>();
  for (const patch of patches) {
    const key = `${patch.start}:${patch.end}`;
    const prior = merged.get(key);
    merged.set(
      key,
      prior
        ? { ...patch, bytes: utf8Encode(utf8Decode(prior.bytes) + utf8Decode(patch.bytes)) }
        : patch
    );
  }
  return applyBytePatches(bytes, [...merged.values()]);
}
export function tableCell(
  parts: PartMap,
  element: ElementModel,
  row: number,
  column: number
): XmlElement {
  if (element.kind !== 'graphicFrame')
    throw new OfficeError('targetMissing', 'Target is not a table.');
  const table = elementsByNs(nativeElement(parts, element), NS.drawing, 'tbl')[0];
  if (!table)
    throw new OfficeError('targetMissing', 'Target is not a table.', {
      elementId: element.elementId
    });
  const lines = directChildren(table, NS.drawing, 'tr');
  const line = lines[row];
  const cell = line && directChildren(line, NS.drawing, 'tc')[column];
  if (!cell)
    throw new OfficeError(
      'targetMissing',
      'Table cell is outside the existing table. Row and column are zero-based; setTableCell does not add rows or columns. Inspect this table before editing. To change its structure, replace the selected table with insertTable or regenerate only the selected page, as authorized by the user.',
      {
        elementId: element.elementId,
        row,
        column,
        rowCount: lines.length,
        columnCount: Math.max(
          0,
          ...lines.map((item) => directChildren(item, NS.drawing, 'tc').length)
        ),
        indexBase: 0
      }
    );
  if (
    ['hMerge', 'vMerge'].some((name) => ['1', 'true'].includes(attr(cell, name) ?? '')) ||
    ['gridSpan', 'rowSpan'].some((name) => Number(attr(cell, name) ?? '1') !== 1)
  ) {
    throw new OfficeError('unsupportedFeature', 'Merged cells are preserve-only.');
  }
  return cell;
}
/** Resize a grid column and keep tc widths on that column in step, so the
 * table stays a single reflowing grid (premixed PowerPoint/WPS files store
 * explicit tcW, which would otherwise hold the old width). */
export function applySetTableColumnWidth(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableColumnWidthCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'graphicFrame')
    throw new OfficeError('targetMissing', 'Target is not a table.');
  const table = elementsByNs(nativeElement(parts, element), NS.drawing, 'tbl')[0];
  const grid = table && directChildren(table, NS.drawing, 'tblGrid')[0];
  if (!table || !grid)
    throw new OfficeError('targetMissing', 'Target is not a table.', {
      elementId: element.elementId
    });
  const columns = directChildren(grid, NS.drawing, 'gridCol');
  const target = columns[command.column];
  if (!target)
    throw new OfficeError(
      'targetMissing',
      'Table column is outside the existing table. Column is zero-based; inspect this table before editing.',
      { elementId: element.elementId, column: command.column, columnCount: columns.length }
    );
  const bytes = requirePart(parts, element.partName);
  const width = String(command.widthEmu);
  const patches: { start: number; end: number; bytes: Uint8Array }[] = [];
  const rewriteWidth = (node: XmlElement) => {
    const attrValue = node.attrs.find(
      (item) => !item.rawName.includes(':') && item.localName === 'w'
    );
    if (attrValue)
      patches.push({
        start: attrValue.valueStart,
        end: attrValue.valueEnd,
        bytes: utf8Encode(width)
      });
  };
  rewriteWidth(target);
  directChildren(table, NS.drawing, 'tr').forEach((row) => {
    const cell = directChildren(row, NS.drawing, 'tc')[command.column];
    const cellProps = cell && directChildren(cell, NS.drawing, 'tcPr')[0];
    const cellWidth = cellProps && directChildren(cellProps, NS.drawing, 'tcW')[0];
    if (cellWidth) rewriteWidth(cellWidth);
  });
  // Apply right-most-first so earlier offsets stay valid.
  patches.sort((a, b) => b.start - a.start);
  parts.set(element.partName, applyBytePatches(bytes, patches));
  return parts;
}

/** Resize one table row and grow/shrink the frame height by the delta, so the
 * table stays the size of its rows rather than clipping or overrunning. */
export function applySetTableRowHeight(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableRowHeightCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'graphicFrame')
    throw new OfficeError('targetMissing', 'Target is not a table.');
  const frame = nativeElement(parts, element);
  const table = elementsByNs(frame, NS.drawing, 'tbl')[0];
  if (!table)
    throw new OfficeError('targetMissing', 'Target is not a table.', {
      elementId: element.elementId
    });
  const rows = directChildren(table, NS.drawing, 'tr');
  const row = rows[command.row];
  if (!row)
    throw new OfficeError(
      'targetMissing',
      'Table row is outside the existing table. Row is zero-based; inspect this table before editing.',
      { elementId: element.elementId, row: command.row, rowCount: rows.length }
    );
  const previous = Number(attr(row, 'h'));
  const delta = command.heightEmu - previous;
  const xfrm = directChildren(frame, NS.presentation, 'xfrm')[0];
  const ext = xfrm && directChildren(xfrm, NS.drawing, 'ext')[0];
  const frameHeight = element.cyEmu + delta;
  if (
    !ext ||
    !Number.isSafeInteger(previous) ||
    previous <= 0 ||
    !Number.isSafeInteger(frameHeight) ||
    frameHeight <= 0 ||
    frameHeight > 2147483647
  )
    throw new OfficeError('unsupportedFeature', 'Invalid table row or frame height.');
  const bytes = requirePart(parts, element.partName);
  const height = (node: XmlElement, value: string) => {
    const attrValue = node.attrs.find(
      (item) => !item.rawName.includes(':') && item.localName === 'h'
    );
    if (attrValue !== undefined)
      return {
        start: attrValue.valueStart,
        end: attrValue.valueEnd,
        bytes: utf8Encode(value)
      };
    return undefined;
  };
  const frameCy = ext.attrs.find((item) => !item.rawName.includes(':') && item.localName === 'cy');
  const patches = [height(row, String(command.heightEmu))].filter((patch) => patch !== undefined);
  if (frameCy)
    patches.push({
      start: frameCy.valueStart,
      end: frameCy.valueEnd,
      bytes: utf8Encode(String(frameHeight))
    });
  if (!patches.length) throw new OfficeError('unsupportedFeature', 'Missing native row height.');
  patches.sort((a, b) => b.start - a.start);
  parts.set(element.partName, applyBytePatches(bytes, patches));
  return parts;
}

export function applySetTableCell(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableCellCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  const cell = tableCell(parts, element, command.row, command.column);
  const body = directChildren(cell, NS.drawing, 'txBody')[0];
  if (!body) throw new OfficeError('unsupportedFeature', 'Table cell has no text body.');
  const pars = directChildren(body, NS.drawing, 'p');
  if (!pars.length) {
    replaceParagraphs(parts, element.partName, body, command.text);
    return parts;
  }
  const bytes = requirePart(parts, element.partName);
  const par = pars[0]!;
  const pPr = directChildren(par, NS.drawing, 'pPr')[0];
  const rPr = elementsByNs(par, NS.drawing, 'rPr')[0];
  const xml = (node: XmlElement | undefined) =>
    node ? utf8Decode(bytes.subarray(node.start, node.end)) : '';
  const p = par.prefix ? par.prefix + ':' : '';
  const replacement = `<${p}p>${xml(pPr)}<${p}r>${xml(rPr)}<${p}t xml:space="preserve">${escapeXmlText(command.text)}</${p}t></${p}r></${p}p>`;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [
      { start: par.start, end: pars.at(-1)!.end, bytes: utf8Encode(replacement) }
    ])
  );
  return parts;
}

/** Fill one table cell via a:tcPr/a:solidFill. 'none' removes the explicit cell
 * fill so the table style's banding/header fill applies again. The fill is the
 * first child of tcPr in schema order, ahead of the border and text properties. */
export function applySetTableCellFill(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableCellFillCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  const cell = tableCell(parts, element, command.row, command.column);
  const bytes = requirePart(parts, element.partName);
  const cellProps = directChildren(cell, NS.drawing, 'tcPr')[0];
  const fillNode = cellProps && directChildren(cellProps, NS.drawing, 'solidFill')[0];
  if (command.fillColor === 'none') {
    if (!fillNode) return parts;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: fillNode.start, end: fillNode.end, bytes: new Uint8Array() }
      ])
    );
    return parts;
  }
  const fragment = `<a:solidFill xmlns:a="${NS.drawing}"><a:srgbClr val="${command.fillColor.slice(1).toUpperCase()}"/></a:solidFill>`;
  if (fillNode) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: fillNode.start, end: fillNode.end, bytes: utf8Encode(fragment) }
      ])
    );
    return parts;
  }
  if (cellProps) {
    // solidFill precedes borders (lnL/lnR/lnT/lnB) in CT_TableCellProperties.
    const border = ['lnL', 'lnR', 'lnT', 'lnB'].reduce<XmlElement | undefined>(
      (found, name) => found ?? directChildren(cellProps, NS.drawing, name)[0],
      undefined
    );
    if (cellProps.openEnd === cellProps.end) {
      // Self-closing <a:tcPr/>: expand it so the fill lands inside.
      const opening = utf8Decode(bytes.slice(cellProps.start, cellProps.openEnd));
      parts.set(
        element.partName,
        applyBytePatches(bytes, [
          {
            start: cellProps.start,
            end: cellProps.end,
            bytes: utf8Encode(`${opening.slice(0, -2)}>${fragment}</${cellProps.rawName}>`)
          }
        ])
      );
      return parts;
    }
    const offset = border ? border.start : cellProps.closeStart;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: offset, end: offset, bytes: utf8Encode(fragment) }])
    );
    return parts;
  }
  // No tcPr yet: insert one with the fill at the head of the cell.
  const tcPr = `<a:tcPr xmlns:a="${NS.drawing}">${fragment}</a:tcPr>`;
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: cell.openEnd, end: cell.openEnd, bytes: utf8Encode(tcPr) }])
  );
  return parts;
}
/** Set one table cell's vertical text anchor via a:tcPr@anchor. Creates a tcPr
 * when the cell has none, and expands a self-closing one so the attribute lands
 * inside it. */
export function applySetTableCellAnchor(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableCellAnchorCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  const cell = tableCell(parts, element, command.row, command.column);
  const bytes = requirePart(parts, element.partName);
  const cellProps = directChildren(cell, NS.drawing, 'tcPr')[0];
  const value = { top: 't', center: 'ctr', bottom: 'b' }[command.anchor];
  if (!cellProps) {
    const tcPr = `<a:tcPr xmlns:a="${NS.drawing}" anchor="${value}"/>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: cell.openEnd, end: cell.openEnd, bytes: utf8Encode(tcPr) }])
    );
    return parts;
  }
  const existing = cellProps.attrs.find((item) => item.localName === 'anchor' && !item.ns);
  if (existing) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: existing.valueStart, end: existing.valueEnd, bytes: utf8Encode(value) }
      ])
    );
    return parts;
  }
  const opening = utf8Decode(bytes.slice(cellProps.start, cellProps.openEnd));
  if (opening.endsWith('/>')) {
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        {
          start: cellProps.start,
          end: cellProps.end,
          bytes: utf8Encode(`${opening.slice(0, -2)} anchor="${value}"></${cellProps.rawName}>`)
        }
      ])
    );
    return parts;
  }
  parts.set(
    element.partName,
    applyBytePatches(bytes, [
      {
        start: cellProps.openEnd - 1,
        end: cellProps.openEnd - 1,
        bytes: utf8Encode(` anchor="${value}"`)
      }
    ])
  );
  return parts;
}

/** Boolean banding flags on a:tblPr, keyed by their command field. */
const TABLE_STYLE_FLAGS: ReadonlyArray<
  [
    keyof SetTableStyleCommand &
      ('firstRow' | 'lastRow' | 'firstColumn' | 'lastColumn' | 'bandColumn' | 'bandRow'),
    string
  ]
> = [
  ['firstRow', 'firstRow'],
  ['lastRow', 'lastRow'],
  ['firstColumn', 'firstCol'],
  ['lastColumn', 'lastCol'],
  ['bandColumn', 'bandCol'],
  ['bandRow', 'bandRow']
];

/** Restyle a native table: rewrite a:tableStyleId text and the a:tblPr banding
 *  flags without touching cell text or geometry. Only provided fields change;
 *  a missing tblPr is created, and a self-closing one is expanded. */
export function applySetTableStyle(
  parts: PartMap,
  model: DocumentModel,
  command: SetTableStyleCommand
): PartMap {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'graphicFrame')
    throw new OfficeError('targetMissing', 'Target is not a table.');
  const table = elementsByNs(nativeElement(parts, element), NS.drawing, 'tbl')[0];
  if (!table)
    throw new OfficeError('targetMissing', 'Target is not a table.', {
      elementId: element.elementId
    });
  const bytes = requirePart(parts, element.partName);
  const props = directChildren(table, NS.drawing, 'tblPr')[0];
  const styleText = command.styleId !== undefined ? escapeXmlText(command.styleId) : undefined;
  const flagText = TABLE_STYLE_FLAGS.flatMap(([field, name]) => {
    const value = command[field];
    return value === undefined ? [] : [`${name}="${value ? '1' : '0'}"`];
  });
  const prefix = table.prefix ? table.prefix + ':' : '';
  const styleMarkup =
    styleText !== undefined ? `<${prefix}tableStyleId>${styleText}</${prefix}tableStyleId>` : '';
  if (!props) {
    // No tblPr: insert a fresh one as the first child of the table.
    const attrs = flagText.length ? ` ${flagText.join(' ')}` : '';
    const markup = `<${prefix}tblPr${attrs}>${styleMarkup}</${prefix}tblPr>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [
        { start: table.openEnd, end: table.openEnd, bytes: utf8Encode(markup) }
      ])
    );
    return parts;
  }
  if (props.openEnd === props.end) {
    // Self-closing <a:tblPr .../>: expand it so flags and style id land inside.
    // Rebuild the opening tag: drop any existing flag attribute we are changing
    // (a duplicate would make the XML invalid) then append the new values.
    let opening = utf8Decode(bytes.slice(props.start, props.openEnd)).slice(0, -2);
    for (const [field, name] of TABLE_STYLE_FLAGS) {
      if (command[field] === undefined) continue;
      opening = opening.replace(new RegExp(`\\s+${name}="[^"]*"`, 'gu'), '');
    }
    const attrs = flagText.length ? ` ${flagText.join(' ')}` : '';
    const expanded = `${opening}${attrs}>${styleMarkup}</${props.rawName}>`;
    parts.set(
      element.partName,
      applyBytePatches(bytes, [{ start: props.start, end: props.end, bytes: utf8Encode(expanded) }])
    );
    return parts;
  }
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const [field, name] of TABLE_STYLE_FLAGS) {
    const value = command[field];
    if (value === undefined) continue;
    const next = value ? '1' : '0';
    const existing = props.attrs.find((item) => item.localName === name && !item.ns);
    if (existing) {
      if (existing.value === next) continue;
      patches.push({ start: existing.valueStart, end: existing.valueEnd, bytes: utf8Encode(next) });
    } else {
      patches.push({
        start: props.openEnd - 1,
        end: props.openEnd - 1,
        bytes: utf8Encode(` ${name}="${next}"`)
      });
    }
  }
  if (styleText !== undefined) {
    const styleNode = directChildren(props, NS.drawing, 'tableStyleId')[0];
    if (styleNode) {
      patches.push({
        start: styleNode.openEnd,
        end: styleNode.closeStart,
        bytes: utf8Encode(styleText)
      });
    } else {
      // tableStyleId is the last child of tblPr; append before its close tag.
      patches.push({
        start: props.closeStart,
        end: props.closeStart,
        bytes: utf8Encode(styleMarkup)
      });
    }
  }
  if (!patches.length) return parts;
  parts.set(element.partName, applyBytePatches(bytes, patches));
  return parts;
}

// Native DrawingML table with the standard "Medium Style 2 - Accent 1" GUID so
// PowerPoint/WPS render a real styled table; cells stay individually editable.
const DEFAULT_TABLE_STYLE = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}';

function tableStyleId(parts: PartMap): string {
  const styled = parts.get('ppt/tableStyles.xml');
  if (!styled) return DEFAULT_TABLE_STYLE;
  return new TextDecoder().decode(styled).includes(OFFICE_THEME_TABLE_STYLE)
    ? OFFICE_THEME_TABLE_STYLE
    : DEFAULT_TABLE_STYLE;
}

export function applyInsertTable(
  parts: PartMap,
  model: DocumentModel,
  command: InsertTableCommand
): PartMap {
  const target = slide(model, command.slideId);
  const slot =
    command.xEmu === undefined
      ? dataMediaSlot(parts, target.partName, 'tbl', command.sharePlaceholder)
      : undefined;
  if (command.xEmu === undefined && !slot)
    throw new OfficeError('operationInvalid', '这页没有表格占位符，需要给出位置和大小。');
  const x = command.xEmu ?? slot!.x;
  const y = command.yEmu ?? slot!.y;
  const cx = command.cxEmu ?? slot!.cx;
  const cy = command.cyEmu ?? slot!.cy;
  const cells = command.rows * command.columns;
  const estimatedNodes = cells * 6 + command.rows + command.columns + 20;
  const estimatedBytes = cells * 100 + (command.rows + command.columns) * 64 + 1024;
  if (
    !Number.isSafeInteger(cells) ||
    estimatedNodes > MAX_XML_NODES ||
    estimatedBytes > MAX_PART_BYTES
  )
    throw new OfficeError(
      'operationInvalid',
      `PPT 表格需要约 ${estimatedNodes} 个 XML 节点、${estimatedBytes} 字节，超过当前解析器的节点或部件资源预算；文档未保存。`
    );
  // An empty editable cell still needs a representable area in the rendered slide.
  if (cx / command.columns < 9525 || cy / command.rows < 9525)
    throw new OfficeError(
      'operationInvalid',
      `PPT 表格 ${command.rows} 行、${command.columns} 列在指定区域中单元格不足 1 像素；请扩大表格区域或拆分表格，文档未保存。`
    );
  const bytes = requirePart(parts, target.partName);
  const root = parseXml(bytes);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Slide has no shape tree.');
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((item) => Number(attr(item, 'id')))
    ) + 1;
  const columnWidth = Math.floor(cx / command.columns);
  const rowHeight = Math.floor(cy / command.rows);
  const grid = Array.from(
    { length: command.columns },
    () => `<a:gridCol w="${columnWidth}"/>`
  ).join('');
  // Explicit type sizes and cell insets keep Office from silently growing the rows
  // past the table placeholder and covering the slide caption.
  const box = { cxEmu: columnWidth, cyEmu: rowHeight } as ElementModel;
  let fontSize = 16;
  const fits = () =>
    (command.cells ?? []).every((row) =>
      row.every((text) => !text || textOccupancy(box, [{ text, fontSizePt: fontSize }]).ratio <= 1)
    );
  while (fontSize > 12 && !fits()) fontSize--;
  if (!fits())
    throw new OfficeError('operationInvalid', '表格文字超过单元格容量。请调整行列或拆分到另一页。');
  const emptyCell = '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>';
  const briefing = !!slot && usesBriefingTheme(parts);
  const dataRows = command.cells?.slice(1) ?? [];
  const alignRight = command.cells?.[0]?.map((_, col) => {
    if (!briefing) return false;
    const values = dataRows.map((row) => row[col]?.trim() ?? '').filter(Boolean);
    return values.length > 0 && values.filter(isStandaloneValue).length >= values.length * 0.8;
  });
  const borders = briefing
    ? ['lnL', 'lnR', 'lnT', 'lnB'].map((side) => `<a:${side}><a:noFill/></a:${side}>`).join('')
    : '';
  const rows = Array.from({ length: command.rows }, (_, index) => {
    const cells = command.cells?.[index];
    const row = cells
      ? cells
          .map((text, col) => {
            const body = serializeParagraph('a', [{ text, fontSizeHundredths: 100 * fontSize }]);
            const aligned = alignRight?.[col]
              ? body.replace('<a:p>', '<a:p><a:pPr algn="r"/>')
              : body;
            return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${aligned}</a:txBody><a:tcPr marL="76200" marR="76200" marT="50800" marB="50800" anchor="ctr">${borders}</a:tcPr></a:tc>`;
          })
          .join('')
      : emptyCell.repeat(command.columns);
    return `<a:tr h="${rowHeight}">${row}</a:tr>`;
  }).join('');
  const tableMark = slot && /^\d+$/.test(slot.idx) ? `<p:ph type="tbl" idx="${slot.idx}"/>` : '';
  const fragment = `<p:graphicFrame xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}"><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr/><p:nvPr>${tableMark}</p:nvPr></p:nvGraphicFramePr><p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>${tableStyleId(parts)}</a:tableStyleId></a:tblPr><a:tblGrid>${grid}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  parts.set(
    target.partName,
    applyBytePatches(bytes, [
      {
        start: tree.closeStart,
        end: tree.closeStart,
        bytes: utf8Encode(fragment)
      }
    ])
  );
  return parts;
}
export function nativeText(root: XmlElement): string {
  return elementsByNs(root, NS.drawing, 't')
    .map((item) =>
      item.children
        .filter((child) => child.kind === 'text')
        .map((child) => (child.kind === 'text' ? child.text : ''))
        .join('')
    )
    .join('');
}
