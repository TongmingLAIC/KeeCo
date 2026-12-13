import { utf8Decode, utf8Encode } from './bytes.js';
import { findElement, type DocumentModel } from './model.js';
import { nativeElement, type PartMap } from './package-ops.js';
import { OfficeError, type GroupElementsCommand, type UngroupElementCommand } from './protocol.js';
import {
  applyBytePatches,
  attr,
  directChildren,
  elementsByNs,
  escapeXmlText,
  NS,
  parseXml,
  type XmlElement
} from './xml.js';

const STACKABLE = ['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'] as const;
const empty = new Uint8Array();

function readEmu(element: XmlElement | undefined, name: string): number {
  const value = element ? attr(element, name) : undefined;
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface Frame {
  off: XmlElement | undefined;
  ext: XmlElement | undefined;
  x: number;
  y: number;
  cx: number;
  cy: number;
}

function frameOf(node: XmlElement): Frame {
  const xfrm =
    elementsByNs(node, NS.drawing, 'xfrm')[0] ?? elementsByNs(node, NS.presentation, 'xfrm')[0];
  const off = xfrm ? directChildren(xfrm, NS.drawing, 'off')[0] : undefined;
  const ext = xfrm ? directChildren(xfrm, NS.drawing, 'ext')[0] : undefined;
  return {
    off,
    ext,
    x: readEmu(off, 'x'),
    y: readEmu(off, 'y'),
    cx: readEmu(ext, 'cx'),
    cy: readEmu(ext, 'cy')
  };
}

/** Byte patch that rewrites a numeric attribute value in place. */
function setAttribute(
  node: XmlElement | undefined,
  name: string,
  value: number
): { start: number; end: number; bytes: Uint8Array } {
  const a = node?.attrs.find((item) => item.localName === name && !item.ns);
  if (!a)
    throw new OfficeError('unsupportedFeature', 'Missing native transform attribute: ' + name);
  return { start: a.valueStart, end: a.valueEnd, bytes: utf8Encode(String(Math.round(value))) };
}

/** Namespace prefixes bound on the document root, defaulting to the canonical ones. */
function prefixes(root: XmlElement): { p: string; a: string } {
  const bind = (ns: string, fallback: string): string => {
    const match = root.attrs.find((item) => item.value === ns && item.rawName.startsWith('xmlns:'));
    return match ? match.rawName.slice(6) : fallback;
  };
  return { p: bind(NS.presentation, 'p'), a: bind(NS.drawing, 'a') };
}

/** Wrap two or more sibling elements into a new group whose frame is their
 *  bounding box. The group's child coordinate space equals that box, so every
 *  child keeps its absolute position without rewriting its own transform. */
export function applyGroupElements(
  parts: PartMap,
  model: DocumentModel,
  command: GroupElementsCommand
): void {
  const slide = model.slides.find((item) => item.slideId === command.slideId);
  if (!slide) throw new OfficeError('targetMissing', `Slide ${command.slideId} is missing.`);
  const bytes = parts.get(slide.partName);
  if (!bytes) throw new OfficeError('targetMissing', `Part ${slide.partName} is missing.`);
  const root = parseXml(bytes);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Shape tree is missing.');
  const siblings = STACKABLE.flatMap((kind) => directChildren(tree, NS.presentation, kind)).sort(
    (left, right) => left.start - right.start
  );
  const selected: XmlElement[] = [];
  for (const elementId of command.elementIds) {
    const { element } = findElement(model, elementId);
    if (element.parentId)
      throw new OfficeError(
        'unsupportedFeature',
        'Only ungrouped shapes, pictures, tables and charts can be grouped.'
      );
    const node = nativeElement(parts, element);
    if (!siblings.some((sibling) => sibling.start === node.start))
      throw new OfficeError('operationInvalid', 'Every grouped element must share one slide.');
    selected.push(node);
  }
  selected.sort((left, right) => left.start - right.start);
  const frames = selected.map(frameOf);
  const minX = Math.min(...frames.map((frame) => frame.x));
  const minY = Math.min(...frames.map((frame) => frame.y));
  const maxX = Math.max(...frames.map((frame) => frame.x + frame.cx));
  const maxY = Math.max(...frames.map((frame) => frame.y + frame.cy));
  const cx = Math.max(1, maxX - minX);
  const cy = Math.max(1, maxY - minY);
  const { p, a } = prefixes(root);
  const ids = elementsByNs(root, NS.presentation, 'cNvPr').map((item) => Number(attr(item, 'id')));
  const fresh = Math.max(0, ...ids.filter((id) => Number.isFinite(id))) + 1;
  if (!Number.isSafeInteger(fresh) || fresh > 0xffffffff)
    throw new OfficeError('packageInvalid', 'Cannot allocate a native group ID.');
  const name = escapeXmlText(command.name ?? `组合 ${fresh}`).replaceAll('"', '&quot;');
  const markup =
    `<${p}:grpSp><${p}:nvGrpSpPr><${p}:cNvPr id="${fresh}" name="${name}"/>` +
    `<${p}:cNvGrpSpPr/><${p}:nvPr/></${p}:nvGrpSpPr>` +
    `<${p}:grpSpPr><${a}:xfrm><${a}:off x="${minX}" y="${minY}"/>` +
    `<${a}:ext cx="${cx}" cy="${cy}"/><${a}:chOff x="${minX}" y="${minY}"/>` +
    `<${a}:chExt cx="${cx}" cy="${cy}"/></${a}:xfrm></${p}:grpSpPr>` +
    selected.map((node) => utf8Decode(bytes.subarray(node.start, node.end))).join('') +
    `</${p}:grpSp>`;
  // The group replaces the first selected element in place; the remaining
  // selected elements are removed so their z-order is now inside the group.
  parts.set(
    slide.partName,
    applyBytePatches(bytes, [
      { start: selected[0]!.start, end: selected[0]!.end, bytes: utf8Encode(markup) },
      ...selected.slice(1).map((node) => ({ start: node.start, end: node.end, bytes: empty }))
    ])
  );
}

/** Dissolve one group, lifting its direct children to the group's parent with
 *  absolute positions preserved. A nested group is rejected so every lifted
 *  child is a plain shape. */
export function applyUngroupElement(
  parts: PartMap,
  model: DocumentModel,
  command: UngroupElementCommand
): void {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'group')
    throw new OfficeError('operationInvalid', 'Only a group can be ungrouped.');
  const node = nativeElement(parts, element);
  const bytes = parts.get(element.partName);
  if (!bytes) throw new OfficeError('targetMissing', `Part ${element.partName} is missing.`);
  const xfrm =
    elementsByNs(node, NS.drawing, 'xfrm')[0] ?? elementsByNs(node, NS.presentation, 'xfrm')[0];
  const off = xfrm ? directChildren(xfrm, NS.drawing, 'off')[0] : undefined;
  const ext = xfrm ? directChildren(xfrm, NS.drawing, 'ext')[0] : undefined;
  const chOff = xfrm ? directChildren(xfrm, NS.drawing, 'chOff')[0] : undefined;
  const chExt = xfrm ? directChildren(xfrm, NS.drawing, 'chExt')[0] : undefined;
  const offX = readEmu(off, 'x');
  const offY = readEmu(off, 'y');
  const extX = readEmu(ext, 'cx') || 1;
  const extY = readEmu(ext, 'cy') || 1;
  const chOffX = readEmu(chOff, 'x');
  const chOffY = readEmu(chOff, 'y');
  const chExtX = readEmu(chExt, 'cx') || extX;
  const chExtY = readEmu(chExt, 'cy') || extY;
  const scaleX = extX / chExtX;
  const scaleY = extY / chExtY;
  const lifted: Uint8Array[] = [];
  for (const child of STACKABLE.flatMap((kind) => directChildren(node, NS.presentation, kind))) {
    if (child.localName === 'grpSp')
      throw new OfficeError(
        'unsupportedFeature',
        'A group that contains another group cannot be ungrouped.'
      );
    const frame = frameOf(child);
    if (!frame.off || !frame.ext)
      throw new OfficeError('unsupportedFeature', 'A grouped child needs an explicit transform.');
    const patches = [
      setAttribute(frame.off, 'x', offX + (frame.x - chOffX) * scaleX),
      setAttribute(frame.off, 'y', offY + (frame.y - chOffY) * scaleY),
      setAttribute(frame.ext, 'cx', frame.cx * scaleX),
      setAttribute(frame.ext, 'cy', frame.cy * scaleY)
    ];
    lifted.push(
      applyBytePatches(
        bytes.subarray(child.start, child.end),
        patches.map((patch) => ({
          start: patch.start - child.start,
          end: patch.end - child.start,
          bytes: patch.bytes
        }))
      )
    );
  }
  if (lifted.length === 0)
    throw new OfficeError('operationInvalid', 'The group has no children to lift.');
  const replacement = new Uint8Array(lifted.reduce((sum, part) => sum + part.length, 0));
  let cursor = 0;
  for (const part of lifted) {
    replacement.set(part, cursor);
    cursor += part.length;
  }
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: node.start, end: node.end, bytes: replacement }])
  );
}
