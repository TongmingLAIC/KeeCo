import type { InspectView } from '@keeco/office-kernel';

export type TemplateSlide = InspectView['slides'][number];
export type TemplateElement = TemplateSlide['elements'][number];
export type Frame = Pick<TemplateElement, 'xEmu' | 'yEmu' | 'cxEmu' | 'cyEmu'>;
type TextSlot = { kind: 'title' | 'text'; key: string; elementId: string; paragraphs: number };
type TableSlot = {
  kind: 'table';
  key: string;
  elementId: string;
  headerRows: number;
  /** 1 when the last row of the data is the table's total. */
  totalRows: number;
  bodyRows: number;
  columns: number;
};
type ChartSlot = { kind: 'chart'; key: string; elementId: string };
export type ListItem = { body: string; elements: string[]; frame: Frame };
export type ListSlot = { kind: 'list'; key: string; items: ListItem[] };
export type TemplateSlot = TextSlot | TableSlot | ChartSlot | ListSlot;

const ordinal = /^(Body\s+|正文\s*)(.*?)([0-9]+|[一二三四五六七八九十]+)$/iu;
export function frameOf(e: Frame): Frame {
  return { xEmu: e.xEmu, yEmu: e.yEmu, cxEmu: e.cxEmu, cyEmu: e.cyEmu };
}
const encloses = (box: Frame, inner: Frame) =>
  box.xEmu <= inner.xEmu + 2 &&
  box.yEmu <= inner.yEmu + 2 &&
  box.xEmu + box.cxEmu >= inner.xEmu + inner.cxEmu - 2 &&
  box.yEmu + box.cyEmu >= inner.yEmu + inner.cyEmu - 2;

function cardItem(body: TemplateElement, elements: TemplateElement[]): ListItem {
  const enclosing = elements
    .filter(
      (e) =>
        e.kind === 'shape' &&
        e.transformEditable &&
        /^装饰|^decoration/i.test(e.name) &&
        encloses(e, body)
    )
    .sort((a, b) => a.cxEmu * a.cyEmu - b.cxEmu * b.cyEmu)[0];
  const frame = frameOf(enclosing ?? body);
  const members = elements.filter(
    (e) =>
      e === body ||
      (e.kind === 'shape' &&
        e.transformEditable &&
        /^(装饰|标签|序号|decoration|label|number)/i.test(e.name) &&
        encloses(frame, e))
  );
  return { body: body.elementId, elements: members.map((e) => e.elementId), frame };
}

export function slotsOf(slide: TemplateSlide): TemplateSlot[] {
  const elements = slide.elements.filter((e) => !e.parentId);
  const texts = elements.filter(
    (e) => e.kind === 'shape' && e.capability === 'editableVerified' && e.paragraphs.length
  );
  const title = texts.find((e) => /^title\b|标题/i.test(e.name));
  const bodies = texts.filter((e) => e !== title && /^(body\b|正文)/i.test(e.name));
  const series = new Map<string, TemplateElement[]>();
  for (const body of bodies) {
    const prefix = ordinal.exec(body.name)?.[2]?.trim();
    if (prefix && body.transformEditable) series.set(prefix, [...(series.get(prefix) ?? []), body]);
  }
  const slots: TemplateSlot[] = [];
  const grouped = new Set<string>();
  for (const [key, group] of series) {
    const members = group.sort((a, b) => a.xEmu - b.xEmu);
    const first = members[0]!;
    const sameRow = members.every(
      (e) =>
        Math.abs(e.yEmu - first.yEmu) <= 2 &&
        Math.abs(e.cyEmu - first.cyEmu) <= 2 &&
        Math.abs(e.cxEmu - first.cxEmu) <= 2
    );
    if (!sameRow) continue;
    const items = members.map((e) => cardItem(e, elements));
    const gap = items[1] ? items[1].frame.xEmu - items[0]!.frame.xEmu - items[0]!.frame.cxEmu : 0;
    if (
      gap < 0 ||
      items.some(
        (item, i) =>
          i > 0 &&
          (Math.abs(item.frame.cxEmu - items[0]!.frame.cxEmu) > 2 ||
            Math.abs(item.frame.xEmu - items[i - 1]!.frame.xEmu - items[i - 1]!.frame.cxEmu - gap) >
              2)
      )
    )
      continue;
    slots.push({ kind: 'list', key: 'list:' + key, items });
    members.forEach((e) => grouped.add(e.elementId));
  }
  const usedKeys = new Set<string>();
  for (const e of elements) {
    if (grouped.has(e.elementId)) continue;
    const kind =
      e === title
        ? 'title'
        : bodies.includes(e)
          ? 'text'
          : e.kind === 'chart'
            ? 'chart'
            : e.kind === 'table'
              ? 'table'
              : undefined;
    if (!kind) continue;
    let key = kind === 'title' ? 'title' : kind + ':' + e.name;
    if (usedKeys.has(key)) key += ':' + e.elementId;
    usedKeys.add(key);
    if (kind === 'chart') slots.push({ kind, key, elementId: e.elementId });
    else if (kind === 'table') {
      const headerRows = e.tableGeometry?.headerRows ?? 0;
      slots.push({
        kind,
        key,
        elementId: e.elementId,
        headerRows,
        totalRows: e.tableGeometry?.totalRows ?? 0,
        bodyRows: (e.rowCount ?? 0) - headerRows,
        columns: e.columnCount ?? 0
      });
    } else slots.push({ kind, key, elementId: e.elementId, paragraphs: e.paragraphs.length });
  }
  return slots;
}

/** Names and shape identities are resolved again from each actual page, including copies. */
export function inspectTemplateSlots(
  view: InspectView
): Omit<InspectView, 'slides'> & { slides: Array<TemplateSlide & { slots: TemplateSlot[] }> } {
  return { ...view, slides: view.slides.map((slide) => ({ ...slide, slots: slotsOf(slide) })) };
}
