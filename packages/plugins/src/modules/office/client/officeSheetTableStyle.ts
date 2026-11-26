import type { XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetReferenceRange } from './officeSheetEditing';
import { sheetCellPosition } from './officeSheetWindow';

/** Table styles are display inheritance, never direct cell edits or format-painter input. */
export function sheetTableCellFormat(tables: XlsxSheet['tables'], cell: string): XlsxCellFormat {
  const position = sheetCellPosition(cell);
  if (!position) return {};
  const result: XlsxCellFormat = {};
  for (const table of tables ?? []) {
    const range = sheetReferenceRange(table.ref);
    if (
      !range ||
      position.row < range.top ||
      position.row > range.bottom ||
      position.column < range.left ||
      position.column > range.right
    )
      continue;
    const rules = new Map((table.styleRules ?? []).map((rule) => [rule.type, rule]));
    const apply = (type: string) => Object.assign(result, rules.get(type)?.format);
    apply('wholeTable');
    const headerRows = table.headerRows ?? 1;
    const totalRows = table.totalRows ?? 0;
    const header = position.row < range.top + headerRows;
    const total = position.row > range.bottom - totalRows;
    const stripe = (direction: 'Row' | 'Column', offset: number) => {
      const first = rules.get(`first${direction}Stripe`);
      const second = rules.get(`second${direction}Stripe`);
      const a = Math.max(1, first?.size ?? 1),
        b = Math.max(1, second?.size ?? 1);
      apply(`${offset % (a + b) < a ? 'first' : 'second'}${direction}Stripe`);
    };
    if (!header && !total) {
      if (table.columnStripes) stripe('Column', position.column - range.left);
      if (table.rowStripes) stripe('Row', position.row - range.top - headerRows);
    }
    if (table.firstColumn && position.column === range.left) apply('firstColumn');
    if (table.lastColumn && position.column === range.right) apply('lastColumn');
    if (header) {
      apply('headerRow');
      if (position.column === range.left) apply('firstHeaderCell');
      if (position.column === range.right) apply('lastHeaderCell');
    }
    if (total) {
      apply('totalRow');
      if (position.column === range.left) apply('firstTotalCell');
      if (position.column === range.right) apply('lastTotalCell');
    }
  }
  return result;
}
