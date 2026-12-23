import {
  applyBytePatches,
  attr,
  directChildren,
  inspectDocument,
  openDocument,
  parseXml,
  parseZip,
  walkElements,
  type DocumentCommand
} from '@keeco/office-kernel';
import { createEditSummary } from './collaboration-summary.js';
import { officePlatform } from './platform.js';

const objectEdits = new Set<string>([
  'replaceText',
  'replaceTextRange',
  'setSoftBreak',
  'setTextBody',
  'setTextRangeStyle',
  'setParagraphProps',
  'setTextColumns',
  'setTextDirection',
  'setElementStyle',
  'setTransform',
  'setShapePreset',
  'setPictureLum',
  'setPictureTransparency',
  'setPictureGrayscale',
  'setPictureCrop',
  'setTableCell',
  'setTableCellAnchor',
  'setTableColumnWidth',
  'setTableRowHeight',
  'setTableCellFill',
  'setTableStyle',
  'setChartData'
] satisfies Extract<DocumentCommand, { elementId: string }>['type'][]);

export function isSlideObjectEditBatch(raw: unknown[]): boolean {
  return (
    raw.length > 0 &&
    raw.every(
      (value) =>
        !!value &&
        typeof value === 'object' &&
        'type' in value &&
        typeof value.type === 'string' &&
        objectEdits.has(value.type) &&
        'elementId' in value &&
        typeof value.elementId === 'string' &&
        value.elementId.trim() !== ''
    )
  );
}

interface SlideObject {
  slideId: string;
  page: number;
  name: string;
  text: string;
  fingerprint: string;
  format: string;
  grouped: boolean;
  paragraphs: string[];
}

const shapes = new Set(['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp']);
const encoder = new TextEncoder();

function supplementaryText(opened: ReturnType<typeof openDocument>) {
  const notes = [...opened.parts.keys()].some((name) => name.startsWith('ppt/notesSlides/'));
  // Shapes already have their text in the native model. Only frames need table and chart inspection.
  const slides = opened.model.slides
    .map((slide) => ({
      ...slide,
      elements: slide.elements.filter((item) => item.kind === 'graphicFrame')
    }))
    .filter((slide) => notes || slide.elements.length);
  if (!slides.length) return [];
  return inspectDocument({ ...opened, model: { ...opened.model, slides } }).slides;
}

function snapshot(content: Uint8Array, summary = false) {
  // This comparison runs under the document lock. Large packages stay on the ordinary CAS path.
  if (
    parseZip(content).entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0) >
    8 * 1024 * 1024
  )
    throw new Error('slide_comparison_too_large');
  const { host } = officePlatform();
  const opened = openDocument(content, host);
  const slides = opened.model.slides;
  const extras = summary ? supplementaryText(opened) : [];
  const frames = new Map(
    extras.flatMap((slide) => slide.elements.map((item) => [item.elementId, item] as const))
  );
  const notes = new Map(extras.map((slide) => [slide.slideId, slide.notes ?? '']));
  const objects = new Map<string, SlideObject>();
  const structure = new Map<string, string>();
  for (const [i, slide] of slides.entries()) {
    const xml = opened.parts.get(slide.partName)!;
    const root = parseXml(xml);
    const patches: Parameters<typeof applyBytePatches>[1] = [];
    let index = 0;
    if (structure.has(slide.partName)) throw new Error('ambiguous_slide');
    walkElements(root, (node) => {
      if (node.ns !== root.ns || !shapes.has(node.localName)) return;
      const item = slide.elements[index++];
      const props = node.children.find(
        (child) => child.kind === 'element' && child.localName.startsWith('nv')
      );
      const identity = props?.kind === 'element' && directChildren(props, root.ns, 'cNvPr')[0];
      if (
        !item ||
        !identity ||
        attr(identity, 'id') !== item.sourceId ||
        attr(identity, 'name') !== item.name ||
        objects.has(item.elementId)
      )
        throw new Error('ambiguous_slide_object');
      const { start, end } = node;
      // Native XML covers formatting and other properties absent from the projected text model.
      if (!item.parentId) patches.push({ start, end, bytes: encoder.encode(item.elementId) });
      const extra = frames.get(item.elementId);
      const contents: typeof patches = [];
      if (summary)
        walkElements(node, (child) => {
          if (child.localName === 't' && child.openEnd < child.closeStart)
            contents.push({
              start: child.openEnd - start,
              end: child.closeStart - start,
              bytes: new Uint8Array()
            });
        });
      const shape = xml.subarray(start, end);
      const text =
        extra?.cells?.map((cell) => cell.text).join('\n') ??
        (extra?.chart ? JSON.stringify(extra.chart) : item.text);
      objects.set(item.elementId, {
        slideId: slide.slideId,
        page: i + 1,
        name: item.name,
        text,
        fingerprint: host.sha256(shape),
        format: summary ? host.sha256(applyBytePatches(shape, contents)) : '',
        grouped: !!item.parentId || item.kind === 'group',
        paragraphs: item.paragraphs.map((p) => p.paragraphId)
      });
    });
    if (index !== slide.elements.length) throw new Error('unresolved_slide_objects');
    structure.set(slide.partName, host.sha256(applyBytePatches(xml, patches)));
  }
  // Relationships, linked chart workbooks, templates and slide order are shared dependencies.
  for (const [part, bytes] of opened.parts)
    if (!structure.has(part)) structure.set(part, host.sha256(bytes));
  return { objects, structure, notes };
}

function changedStructure(base: ReturnType<typeof snapshot>, head: ReturnType<typeof snapshot>) {
  return (
    base.structure.size !== head.structure.size ||
    [...base.structure].some(([part, digest]) => head.structure.get(part) !== digest)
  );
}

export function rebaseSlideCommands(
  base: Uint8Array,
  head: Uint8Array,
  raw: unknown[]
): unknown[] | undefined {
  if (!isSlideObjectEditBatch(raw)) return;
  try {
    const previous = snapshot(base);
    const current = snapshot(head);
    if (changedStructure(previous, current)) return;
    for (const command of raw as Record<string, unknown>[]) {
      const id = String(command.elementId);
      const old = previous.objects.get(id);
      const next = current.objects.get(id);
      if (
        !old ||
        !next ||
        old.grouped ||
        next.grouped ||
        old.slideId !== next.slideId ||
        old.fingerprint !== next.fingerprint ||
        (command.slideId !== undefined && command.slideId !== next.slideId) ||
        (command.paragraphId !== undefined &&
          !next.paragraphs.includes(String(command.paragraphId)))
      )
        return;
    }
    return raw;
  } catch {
    return;
  }
}

export function summarizeSlideHumanEdits(before?: Uint8Array, after?: Uint8Array) {
  return createEditSummary(before, after, (base, current, add) => {
    const prior = snapshot(base, true);
    const next = snapshot(current, true);
    let partial = changedStructure(prior, next);
    const excerpt = (value: string) => {
      if (value.length <= 240) return value;
      partial = true;
      return Array.from(value.slice(0, 480)).slice(0, 240).join('') + '…';
    };
    for (const elementId of new Set([...next.objects.keys(), ...prior.objects.keys()])) {
      const left = prior.objects.get(elementId);
      const right = next.objects.get(elementId);
      if (left?.fingerprint === right?.fingerprint && left?.text === right?.text) continue;
      const { slideId, page, name } = (right ?? left)!;
      const styleOnly = left?.text === right?.text;
      if (styleOnly || left?.format !== right?.format) partial = true;
      if (
        !add({
          slideId,
          page,
          elementId,
          name: excerpt(name),
          kind: !left ? 'inserted' : !right ? 'deleted' : styleOnly ? 'style' : 'edited',
          ...(left ? { before: excerpt(left.text) } : {}),
          ...(right ? { after: excerpt(right.text) } : {})
        })
      )
        return true;
    }
    for (const slideId of new Set([...next.notes.keys(), ...prior.notes.keys()])) {
      const previous = prior.notes.get(slideId) ?? '';
      const text = next.notes.get(slideId) ?? '';
      if (
        previous !== text &&
        !add({ kind: 'notes', slideId, before: excerpt(previous), after: excerpt(text) })
      )
        return true;
    }
    return partial;
  });
}
