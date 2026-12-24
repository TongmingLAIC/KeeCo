import {
  OfficeError,
  textOccupancy,
  OFFICE_CHART_KINDS,
  type DocumentCommand
} from '@keeco/office-kernel';
import {
  frameOf,
  slotsOf,
  type Frame,
  type ListSlot,
  type TemplateElement,
  type TemplateSlide
} from './slots.js';

function invalid(reason: string): never {
  throw new OfficeError('operationInvalid', reason);
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (v: unknown) => v === null || v === '' || (Array.isArray(v) && !v.length);
function paragraphs(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\r?\n/);
  if (
    Array.isArray(value) &&
    value.length &&
    value.every((p): p is string => typeof p === 'string')
  )
    return value.flatMap((p) => p.split(/\r?\n/));
  return invalid('A template text slot or card needs text or an array of paragraphs.');
}

function fillText(
  element: TemplateElement,
  id: string,
  frame: Frame,
  lines: string[]
): DocumentCommand {
  const template = lines.map((text, i) => {
    const p = element.paragraphs[Math.min(i, element.paragraphs.length - 1)];
    return {
      text,
      size: p?.runs[0]?.fontSizePt ?? element.fontSizePt ?? 18,
      lineSpacing: p?.lineSpacing
    };
  });
  const geometry = {
    ...frame,
    fontSize: element.fontSizePt === undefined ? undefined : (element.fontSizePt * 4) / 3,
    characterSpacingPt: element.characterSpacingPt
  };
  const baseline = textOccupancy(
    { ...geometry, ...frameOf(element) },
    element.paragraphs.map((p) => ({
      text: p.text,
      fontSizePt: p.runs[0]?.fontSizePt ?? element.fontSizePt,
      lineSpacing: p.lineSpacing
    }))
  );
  // Imported templates can intentionally use tight one-line boxes; retain their proven fit.
  const capacity = Math.max(1.02, baseline.ratio);
  for (let percent = 100; percent >= 75; percent -= 5) {
    const scaled = template.map((p) => ({
      text: p.text,
      fontSizePt: Math.round(p.size * percent) / 100,
      lineSpacing: p.lineSpacing
    }));
    const occupancy = textOccupancy(geometry, scaled);
    if (occupancy.ratio <= capacity)
      return {
        type: 'setTextBody',
        elementId: id,
        stylePolicy: 'inheritFirstRun',
        paragraphs: scaled.map((p) => ({
          runs: [
            {
              text: p.text,
              ...(percent === 100 ? {} : { fontSizeHundredths: Math.round(p.fontSizePt * 100) })
            }
          ]
        }))
      };
  }
  return invalid('文字无法放入「' + element.name + '」，请将内容拆到另一页。');
}

function listCommands(
  slot: ListSlot,
  values: unknown,
  elements: Map<string, TemplateElement>
): DocumentCommand[] {
  if (!Array.isArray(values)) return invalid('A list slot needs an array of card contents.');
  const items = slot.items;
  if (!values.length)
    return items.flatMap((item) =>
      item.elements.map((elementId) => ({ type: 'deleteElement' as const, elementId }))
    );
  const first = items[0]!.frame,
    last = items.at(-1)!.frame;
  const span = last.xEmu + last.cxEmu - first.xEmu;
  const gap = items.length > 1 ? items[1]!.frame.xEmu - first.xEmu - first.cxEmu : 0;
  const width = (span - gap * (values.length - 1)) / values.length;
  if (width < 12700) return invalid('卡片已经放不下，请将清单拆页。');
  const copies: DocumentCommand[] = [],
    edits: DocumentCommand[] = [];
  for (const [i, value] of values.entries()) {
    const item = items[Math.min(items.length - 1, i)]!;
    const start = first.xEmu + Math.round(i * (width + gap));
    for (const elementId of item.elements) {
      const element = elements.get(elementId)!;
      const left = Math.round(((element.xEmu - item.frame.xEmu) * width) / item.frame.cxEmu);
      const right = Math.round(
        ((element.xEmu + element.cxEmu - item.frame.xEmu) * width) / item.frame.cxEmu
      );
      // A square mark, such as a node on a milestone line, keeps its shape and its centre.
      const square = elementId !== item.body && element.cxEmu === element.cyEmu;
      const frame = {
        ...frameOf(element),
        xEmu: start + (square ? Math.round((left + right - element.cxEmu) / 2) : left),
        cxEmu: square ? element.cxEmu : right - left
      };
      let id = elementId;
      const badge = /^序号\s+\d+$/.test(element.name);
      const number = String(i + 1).padStart(element.text.length, '0');
      if (i >= items.length) {
        id = 'card-' + i + '-' + elementId;
        const name =
          elementId === item.body
            ? element.name.replace(/(?:\d+|[一二三四五六七八九十]+)$/u, String(i + 1))
            : badge
              ? '序号 ' + number
              : element.name;
        copies.push({ type: 'duplicateElement', elementId, clientRef: id, name, ...frame });
      } else if (frame.xEmu !== element.xEmu || frame.cxEmu !== element.cxEmu) {
        edits.push({ type: 'setTransform', elementId: id, ...frame });
      }
      if (elementId === item.body) edits.push(fillText(element, id, frame, paragraphs(value)));
      else if (badge && number !== element.text) edits.push(fillText(element, id, frame, [number]));
    }
  }
  for (const item of items.slice(values.length))
    for (const elementId of item.elements) edits.push({ type: 'deleteElement', elementId });
  return [...copies, ...edits];
}

function tableCommands(
  e: TemplateElement,
  data: unknown,
  page: TemplateSlide,
  height: number
): DocumentCommand[] {
  const geometry = e.tableGeometry;
  if (!geometry || !e.cells?.every((cell) => cell.editable))
    return invalid('此表格结构仅可保留，不能调整行数。');
  const { headerRows, totalRows, columnWidths, rowHeights } = geometry;
  if (
    !Array.isArray(data) ||
    !data.length ||
    !data.every(
      (row): row is string[] =>
        Array.isArray(row) &&
        row.length === columnWidths.length &&
        row.every((cell) => typeof cell === 'string')
    )
  )
    return invalid('表格槽需要与原表列数一致的数据行，不含表头。');
  const rows = data.length + headerRows,
    elementId = e.elementId;
  // A total row stays last; the rows above it extend the template's body-row pattern
  // (including explicit alternating fills).
  const bodyEnd = rowHeights.length - totalRows;
  const styleRow = (i: number) =>
    totalRows && i === rows - 1
      ? rowHeights.length - 1
      : i < bodyEnd
        ? i
        : headerRows < bodyEnd
          ? headerRows + ((i - headerRows) % (bodyEnd - headerRows))
          : rowHeights.length - 1;
  const heights = Array.from({ length: rows }, (_, i) => rowHeights[styleRow(i)]!);
  const natural = heights.reduce((total, h) => total + h, 0);
  const below = page.elements.filter(
    (other) =>
      other !== e &&
      other.yEmu >= e.yEmu + e.cyEmu &&
      other.xEmu < e.xEmu + e.cxEmu &&
      other.xEmu + other.cxEmu > e.xEmu
  );
  const boundary = Math.min(height, ...below.map((other) => other.yEmu)) - e.yEmu;
  // Keep up to twelve points of the existing clearance before the caption or page edge.
  const available = boundary - Math.min(12 * 12700, Math.max(0, boundary - e.cyEmu));
  if (!Number.isFinite(natural) || !(natural > 0) || Math.min(available, natural) / rows < 9525)
    return invalid('当前页面容不下这些数据行，请将表格拆到另一页。');
  const cellsByRow = e.cells.reduce<Map<number, Map<number, number>>>((all, cell) => {
    const cols = all.get(cell.row) ?? new Map<number, number>();
    if (cell.fontSizePt) cols.set(cell.column, cell.fontSizePt);
    all.set(cell.row, cols);
    return all;
  }, new Map());
  const cyEmu = Math.min(available, natural);
  const scale = cyEmu / natural;
  for (const [i, row] of data.entries())
    for (const [col, text] of row.entries()) {
      const size = cellsByRow.get(styleRow(i + headerRows))?.get(col) ?? 16;
      const box = { cxEmu: columnWidths[col]!, cyEmu: heights[i + headerRows]! * scale };
      if (text && textOccupancy(box, [{ text, fontSizePt: size }]).ratio > 1.02)
        return invalid('数据行放不下，请将表格拆到另一页。');
    }
  const commands: DocumentCommand[] = [];
  for (let n = bodyEnd; n < rows - totalRows; n++)
    commands.push({ type: 'insertTableRow', elementId, row: n - 1, sourceRow: styleRow(n) });
  for (let n = bodyEnd; n > rows - totalRows; n--)
    commands.push({ type: 'deleteTableRow', elementId, row: n - 1 });
  if (cyEmu !== natural) commands.push({ type: 'setTransform', elementId, ...frameOf(e), cyEmu });
  for (const [i, row] of data.entries())
    for (const [column, text] of row.entries())
      commands.push({ type: 'setTableCell', elementId, row: i + headerRows, column, text });
  return commands;
}

function chartCommand(element: TemplateElement, data: unknown): DocumentCommand {
  if (
    !record(data) ||
    Object.keys(data).some(
      (key) => !['chartType', 'title', 'categories', 'series', 'highlightCategory'].includes(key)
    )
  )
    return invalid('A chart slot needs categories and series.');
  const chartType = data['chartType'] ?? element.chart?.kind;
  if (!OFFICE_CHART_KINDS.some((kind) => kind === chartType))
    return invalid('Unsupported chart type.');
  // Kernel validation checks series values, category counts and mutable chart dependencies before saving.
  return {
    ...data,
    chartType,
    title: data['title'] ?? element.chart?.title,
    type: 'setChartData',
    elementId: element.elementId
  } as Extract<DocumentCommand, { type: 'setChartData' }>;
}

export function adaptiveCommands(
  page: TemplateSlide,
  height: number,
  title: string,
  content: unknown
): DocumentCommand[] {
  if (!record(content))
    return invalid('slots must be an object keyed by the inspected slot names.');
  const slots = slotsOf(page);
  const offered = new Map(slots.map((slot) => [slot.key, slot]));
  const elements = new Map(page.elements.map((e) => [e.elementId, e]));
  const commands: DocumentCommand[] = [];
  const entries = Object.entries(content);
  if (offered.has('title') && !Object.hasOwn(content, 'title')) entries.unshift(['title', title]);
  for (const [key, value] of entries) {
    const slot = offered.get(key);
    if (!slot) return invalid('未知的页面槽位「' + key + '」，请重新 inspect 本页。');
    if (slot.kind === 'list') {
      commands.push(...listCommands(slot, empty(value) ? [] : value, elements));
      continue;
    }
    const e = elements.get(slot.elementId)!;
    if (empty(value)) commands.push({ type: 'deleteElement', elementId: e.elementId });
    else if (slot.kind === 'table') commands.push(...tableCommands(e, value, page, height));
    else if (slot.kind === 'chart') commands.push(chartCommand(e, value));
    else commands.push(fillText(e, e.elementId, frameOf(e), paragraphs(value)));
  }
  return commands;
}
