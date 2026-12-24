import { utf8Encode } from './bytes.js';
import { findElement, type DocumentModel } from './model.js';
import { nativeElement, type PartMap } from './package-ops.js';
import {
  OfficeError,
  type DuplicateElementCommand,
  type TableColumnCommand,
  type TableRowCommand
} from './protocol.js';
import { tableSizeAttributes } from './theme-slide.js';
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

type Patch = Parameters<typeof applyBytePatches>[1][number];
const empty = new Uint8Array();

function changeAttribute(
  node: XmlElement | undefined,
  name: string,
  value: string | number
): Patch {
  const a = node?.attrs.find((item) => item.localName === name && !item.ns);
  if (!a) throw new OfficeError('unsupportedFeature', 'Missing native attribute: ' + name);
  const escaped = escapeXmlText(String(value)).replaceAll('"', '&quot;').replaceAll("'", '&apos;');
  return { start: a.valueStart, end: a.valueEnd, bytes: utf8Encode(escaped) };
}

/** All offsets come from the original part, including when taking a copy of a subtree. */
function copied(bytes: Uint8Array, node: XmlElement, patches: Patch[]): Uint8Array {
  return applyBytePatches(
    bytes.subarray(node.start, node.end),
    patches.map((p) => ({
      ...p,
      start: p.start - node.start,
      end: p.end - node.start
    }))
  );
}

// Office writes optional editor creation IDs on objects/rows. Let Office assign fresh ones.
function identityExtensions(node: XmlElement): Patch[] {
  return [NS.drawing, NS.presentation]
    .flatMap((ns) => elementsByNs(node, ns, 'ext'))
    .filter((ext) =>
      ext.children.some(
        (child) => child.kind === 'element' && ['creationId', 'rowId'].includes(child.localName)
      )
    )
    .map((ext) => ({ start: ext.start, end: ext.end, bytes: empty }));
}

export function applyDuplicateElement(
  parts: PartMap,
  model: DocumentModel,
  cmd: DuplicateElementCommand
) {
  const { element } = findElement(model, cmd.elementId);
  const node = nativeElement(parts, element);
  const table = elementsByNs(node, NS.drawing, 'tbl')[0];
  if (
    element.parentId ||
    !(
      element.kind === 'shape' ||
      element.kind === 'picture' ||
      (element.kind === 'graphicFrame' && table)
    )
  )
    throw new OfficeError(
      'unsupportedFeature',
      'Only ungrouped shapes, pictures and native tables can be duplicated.'
    );
  const bytes = parts.get(element.partName)!;
  const all = elementsByNs(parseXml(bytes), NS.presentation, 'cNvPr');
  const fresh = Math.max(0, ...all.map((p) => Number(attr(p, 'id')))) + 1;
  if (!Number.isSafeInteger(fresh) || fresh > 0xffffffff)
    throw new OfficeError('packageInvalid', 'Cannot allocate a native shape ID.');
  const identity = elementsByNs(node, NS.presentation, 'cNvPr')[0];
  const patches = [changeAttribute(identity, 'id', fresh), ...identityExtensions(node)];
  if (cmd.name !== undefined) patches.push(changeAttribute(identity, 'name', cmd.name));
  if (cmd.xEmu !== undefined) {
    const xfrm =
      elementsByNs(node, NS.drawing, 'xfrm')[0] ?? elementsByNs(node, NS.presentation, 'xfrm')[0];
    if (!xfrm)
      throw new OfficeError(
        'unsupportedFeature',
        'The requested clone frame needs an explicit transform.'
      );
    const off = directChildren(xfrm, NS.drawing, 'off')[0],
      ext = directChildren(xfrm, NS.drawing, 'ext')[0];
    patches.push(
      changeAttribute(off, 'x', cmd.xEmu),
      changeAttribute(off, 'y', cmd.yEmu!),
      changeAttribute(ext, 'cx', cmd.cxEmu!),
      changeAttribute(ext, 'cy', cmd.cyEmu!)
    );
    if (table)
      patches.push(
        ...tableSizeAttributes(table, cmd.cxEmu!, cmd.cyEmu!).map(([n, k, v]) =>
          changeAttribute(n, k, v)
        )
      );
  }
  parts.set(
    element.partName,
    applyBytePatches(bytes, [
      { start: node.end, end: node.end, bytes: copied(bytes, node, patches) }
    ])
  );
}

export function applyTableRow(parts: PartMap, model: DocumentModel, cmd: TableRowCommand) {
  const { element } = findElement(model, cmd.elementId);
  const shape = nativeElement(parts, element);
  const table = elementsByNs(shape, NS.drawing, 'tbl')[0];
  if (element.parentId || !table)
    throw new OfficeError('unsupportedFeature', 'An ungrouped native table is required.');
  // A vertical merge can span rows on either side of the selected row.
  if (
    elementsByNs(table, NS.drawing, 'tc').some(
      (cell) =>
        ['hMerge', 'vMerge'].some((k) => ['1', 'true'].includes(attr(cell, k) ?? '')) ||
        ['rowSpan', 'gridSpan'].some((k) => Number(attr(cell, k) ?? 1) !== 1)
    )
  )
    throw new OfficeError('unsupportedFeature', 'Merged table rows are preserve-only.');
  const rows = directChildren(table, NS.drawing, 'tr');
  const row = rows[cmd.row];
  if (!row) throw new OfficeError('targetMissing', 'Table row is outside the inspected table.');
  const inserting = cmd.type === 'insertTableRow';
  if (!inserting && rows.length === 1)
    throw new OfficeError('operationInvalid', 'A table must retain one row.');
  const source = inserting ? rows[cmd.sourceRow ?? cmd.row] : row;
  if (!source) throw new OfficeError('targetMissing', 'Source row is outside the inspected table.');
  const h = Number(attr(source, 'h'));
  const next = element.cyEmu + (inserting ? h : -h);
  if (
    !Number.isSafeInteger(h) ||
    h <= 0 ||
    !Number.isSafeInteger(next) ||
    next <= 0 ||
    next > 2147483647
  )
    throw new OfficeError('unsupportedFeature', 'Invalid table row or frame height.');
  const xfrm = directChildren(shape, NS.presentation, 'xfrm')[0];
  const ext = xfrm && directChildren(xfrm, NS.drawing, 'ext')[0];
  const bytes = parts.get(element.partName)!;
  let change: Patch = { start: row.start, end: row.end, bytes: empty };
  if (inserting) {
    const patches = identityExtensions(source);
    for (const text of elementsByNs(source, NS.drawing, 't')) {
      if (text.closeStart >= text.openEnd)
        patches.push({ start: text.openEnd, end: text.closeStart, bytes: empty });
    }
    change = { start: row.end, end: row.end, bytes: copied(bytes, source, patches) };
  }
  parts.set(element.partName, applyBytePatches(bytes, [changeAttribute(ext, 'cy', next), change]));
}

export function applyTableColumn(parts: PartMap, model: DocumentModel, cmd: TableColumnCommand) {
  const { element } = findElement(model, cmd.elementId);
  const shape = nativeElement(parts, element);
  const table = elementsByNs(shape, NS.drawing, 'tbl')[0];
  if (element.parentId || !table)
    throw new OfficeError('unsupportedFeature', 'An ungrouped native table is required.');
  // A horizontal merge can span columns on either side of the selected column.
  if (
    elementsByNs(table, NS.drawing, 'tc').some(
      (cell) =>
        ['hMerge', 'vMerge'].some((k) => ['1', 'true'].includes(attr(cell, k) ?? '')) ||
        ['rowSpan', 'gridSpan'].some((k) => Number(attr(cell, k) ?? 1) !== 1)
    )
  )
    throw new OfficeError('unsupportedFeature', 'Merged table columns are preserve-only.');
  const grid = directChildren(table, NS.drawing, 'tblGrid')[0];
  const columns = grid ? directChildren(grid, NS.drawing, 'gridCol') : [];
  const target = columns[cmd.column];
  if (!grid || !target)
    throw new OfficeError('targetMissing', 'Table column is outside the inspected table.');
  const inserting = cmd.type === 'insertTableColumn';
  if (!inserting && columns.length === 1)
    throw new OfficeError('operationInvalid', 'A table must retain one column.');
  const sourceColumn = inserting ? (cmd.sourceColumn ?? cmd.column) : cmd.column;
  const sourceGrid = columns[sourceColumn];
  if (!sourceGrid)
    throw new OfficeError('targetMissing', 'Source column is outside the inspected table.');
  const w = Number(attr(sourceGrid, 'w'));
  const next = element.cxEmu + (inserting ? w : -w);
  if (
    !Number.isSafeInteger(w) ||
    w <= 0 ||
    !Number.isSafeInteger(next) ||
    next <= 0 ||
    next > 2147483647
  )
    throw new OfficeError('unsupportedFeature', 'Invalid table column or frame width.');
  const xfrm = directChildren(shape, NS.presentation, 'xfrm')[0];
  const ext = xfrm && directChildren(xfrm, NS.drawing, 'ext')[0];
  const bytes = parts.get(element.partName)!;
  const patches: Patch[] = [changeAttribute(ext, 'cx', next)];
  // Every row gains or loses its cell at the same column index, so the grid
  // stays rectangular. Insertions clone each row's own source cell to keep its
  // per-row styling, then clear its text.
  const clearText = (cell: XmlElement): Patch[] =>
    elementsByNs(cell, NS.drawing, 't')
      .filter((text) => text.closeStart >= text.openEnd)
      .map((text) => ({ start: text.openEnd, end: text.closeStart, bytes: empty }));
  for (const row of directChildren(table, NS.drawing, 'tr')) {
    const cells = directChildren(row, NS.drawing, 'tc');
    const cell = cells[cmd.column];
    if (!cell)
      throw new OfficeError('targetMissing', 'Table row is missing the target column cell.');
    if (inserting) {
      const source = cells[sourceColumn];
      if (!source)
        throw new OfficeError('targetMissing', 'Source column cell is outside the inspected row.');
      patches.push({
        start: cell.end,
        end: cell.end,
        bytes: copied(bytes, source, clearText(source))
      });
    } else {
      patches.push({ start: cell.start, end: cell.end, bytes: empty });
    }
  }
  if (inserting) {
    patches.push({ start: target.end, end: target.end, bytes: copied(bytes, sourceGrid, []) });
  } else {
    patches.push({ start: target.start, end: target.end, bytes: empty });
  }
  parts.set(element.partName, applyBytePatches(bytes, patches));
}
