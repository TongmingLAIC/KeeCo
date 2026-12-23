import { parseZip } from '@keeco/office-kernel';
import { createEditSummary, OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT } from './collaboration-summary.js';
import { OoxmlPackage } from './ooxml-package.js';
import {
  cellName,
  commandCellBounds,
  parseCellEdits,
  sharedStrings,
  sheetData,
  workbookSafety,
  workbookSheets
} from './xlsx-format.js';

type Cell = ReturnType<typeof sheetData>['cells'][number];
type CellChange = { before: Cell | undefined; after: Cell | undefined };

function cellTargets(raw: unknown[]) {
  try {
    const targets = [];
    for (const command of parseCellEdits(raw)) {
      if (
        command.type !== 'setTableCell' &&
        command.type !== 'setCellFormula' &&
        command.type !== 'setCellStyle' &&
        command.type !== 'setRangeValues' &&
        command.type !== 'setRangeStyle'
      )
        return;
      const bounds = commandCellBounds(command);
      if (!bounds) return;
      targets.push({ sheetId: command.sheetId, ...bounds });
    }
    return targets;
  } catch {
    return;
  }
}

export function isSheetCellEditBatch(raw: unknown[]): boolean {
  return !!cellTargets(raw);
}

function workbook(bytes: Uint8Array) {
  if (bytes.byteLength > OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT)
    throw new Error('Workbook exceeds collaboration comparison limit');
  const xmlBytes = parseZip(bytes).entries.reduce(
    (total, part) =>
      part.name.startsWith('xl/') && part.name.endsWith('.xml')
        ? total + part.uncompressedSize
        : total,
    0
  );
  if (xmlBytes > 4 * 1024 * 1024)
    throw new Error('Workbook exceeds collaboration comparison limit');
  const archive = new OoxmlPackage(bytes);
  const sheets = workbookSheets(archive);
  const strings = sharedStrings(archive);
  return {
    sheets,
    protected: workbookSafety(archive).protected,
    read: (sheet: (typeof sheets)[number]) => sheetData(archive, sheet, strings)
  };
}

function* sheetChanges(base: Uint8Array, head: Uint8Array) {
  const old = workbook(base);
  const current = workbook(head);
  if (
    old.protected ||
    current.protected ||
    JSON.stringify(old.sheets) !== JSON.stringify(current.sheets)
  )
    throw new Error('Workbook structure changed or protected');
  for (const sheet of old.sheets) {
    const before = old.read(sheet);
    const after = current.read(sheet);
    const remaining = new Map(before.cells.map((cell) => [cell.cell, cell]));
    const changes = new Map<string, CellChange>();
    let added = false;
    for (const cell of after.cells) {
      const prior = remaining.get(cell.cell);
      remaining.delete(cell.cell);
      if (!prior) added = true;
      // Derived formula caches can change when an unrelated input is saved.
      if (
        prior &&
        prior.style === cell.style &&
        prior.hyperlink === cell.hyperlink &&
        prior.formula === cell.formula &&
        (cell.formula || (prior.type === cell.type && prior.value === cell.value))
      )
        continue;
      changes.set(cell.cell, { before: prior, after: cell });
    }
    for (const [address, cell] of remaining)
      changes.set(address, { before: cell, after: undefined });
    const structural =
      before.protected ||
      after.protected ||
      JSON.stringify(before.mergedCells) !== JSON.stringify(after.mergedCells) ||
      after.rowCount < before.rowCount ||
      after.columnCount < before.columnCount ||
      (remaining.size > 0 && added) ||
      (!added && (after.rowCount > before.rowCount || after.columnCount > before.columnCount));
    yield { sheetId: sheet.id, structural, changes };
  }
}

// The caller must also verify that all intervening receipts contain only cell edits.
// Snapshots cannot identify a row move that preserves the same coordinates and values.
export function rebaseSheetCommands(
  base: Uint8Array,
  head: Uint8Array,
  raw: unknown[]
): unknown[] | undefined {
  const targets = cellTargets(raw);
  if (!targets) return;
  try {
    const sheets = new Set(targets.map((target) => target.sheetId));
    for (const { sheetId, structural, changes } of sheetChanges(base, head)) {
      if (structural) return;
      if (!sheets.delete(sheetId) || !changes.size) continue;
      for (const target of targets) {
        if (target.sheetId !== sheetId) continue;
        for (let row = target.top; row <= target.bottom; row++)
          for (let column = target.left; column <= target.right; column++)
            if (changes.has(cellName(row, column))) return;
      }
    }
    if (!sheets.size) return raw;
  } catch {
    return;
  }
}

const valueOf = (cell?: Cell) => (cell?.formula ? '=' + cell.formula : cell?.value || undefined);

export function summarizeSheetHumanEdits(before?: Uint8Array, after?: Uint8Array) {
  return createEditSummary(before, after, (base, current, add) => {
    let partial = false;
    const excerpt = (value: string) => {
      if (value.length <= 240) return value;
      partial = true;
      return Array.from(value.slice(0, 480)).slice(0, 240).join('') + '…';
    };
    for (const { sheetId, structural, changes } of sheetChanges(base, current)) {
      if (structural) partial = true;
      for (const [cell, change] of changes) {
        const prior = valueOf(change.before);
        const next = valueOf(change.after);
        const typeChanged =
          !!change.before && !!change.after && change.before.type !== change.after.type;
        const styleOnly =
          prior === next &&
          !typeChanged &&
          Boolean(change.before?.formula) === Boolean(change.after?.formula);
        if (styleOnly || (change.before?.style ?? 0) !== (change.after?.style ?? 0)) partial = true;
        const kind = styleOnly
          ? 'style'
          : prior === undefined
            ? 'inserted'
            : next === undefined
              ? 'deleted'
              : 'edited';
        if (
          !add({
            sheetId,
            cell,
            kind,
            ...(!styleOnly && prior !== undefined ? { before: excerpt(prior) } : {}),
            ...(!styleOnly && next !== undefined ? { after: excerpt(next) } : {}),
            ...(typeChanged
              ? { beforeType: change.before!.type, afterType: change.after!.type }
              : {}),
            ...(change.before?.formula ? { beforeFormula: true } : {}),
            ...(change.after?.formula ? { afterFormula: true } : {})
          })
        )
          return true;
      }
    }
    return partial;
  });
}
