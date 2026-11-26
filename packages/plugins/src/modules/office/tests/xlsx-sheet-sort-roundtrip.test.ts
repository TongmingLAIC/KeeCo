import { describe, expect, it } from 'vitest';
import { XlsxFormatEngine } from '../service/src/xlsx-format';
import { sheetColumnName, sheetSortValues } from '../client/officeSheetEditing';

interface SheetCellView {
  cell: string;
  value?: string;
}
interface SheetView {
  sheetId: string;
  cells: SheetCellView[];
  window: { rowStart: number; columnStart: number; rowCount: number; columnCount: number };
}

/** The toolbar sort is a client command; run it through the real xlsx engine. */
function workbookWithBlankRow() {
  const engine = new XlsxFormatEngine();
  let document = (engine.create('排序') as { document: Uint8Array }).document;
  const created = engine.inspect(document).metadata as unknown as { sheets: SheetView[] };
  const sheetId = created.sheets[0]!.sheetId;
  document = engine.apply(document, [
    { type: 'setTableCell', sheetId, cell: 'A1', value: '名称' },
    { type: 'setTableCell', sheetId, cell: 'B1', value: '数量' },
    { type: 'setTableCell', sheetId, cell: 'A2', value: '香蕉' },
    { type: 'setTableCell', sheetId, cell: 'B2', number: 1 },
    // A hand-edited sheet almost always has a blank row like A3/B3.
    { type: 'setTableCell', sheetId, cell: 'A4', value: '苹果' },
    { type: 'setTableCell', sheetId, cell: 'B4', number: 3 },
    { type: 'setTableCell', sheetId, cell: 'A5', value: '橙子' },
    { type: 'setTableCell', sheetId, cell: 'B5', number: 2 }
  ] as never).document;
  const inspect = () => {
    const metadata = engine.inspect(document, {
      sheetId,
      rowStart: 1,
      columnStart: 1,
      rowCount: 20,
      columnCount: 10
    }).metadata as unknown as { sheets: SheetView[] };
    return metadata.sheets.find((sheet) => sheet.sheetId === sheetId)!;
  };
  return {
    sheetId,
    inspect,
    apply: (commands: unknown[]) => {
      document = engine.apply(document, commands as never).document;
    }
  };
}

function columnA(sheet: SheetView) {
  const byCell = new Map(sheet.cells.map((cell) => [cell.cell, cell]));
  return [1, 2, 3, 4, 5].map((row) => byCell.get(`A${row}`)?.value ?? null);
}

describe('sheet sort over a real workbook', () => {
  it('reorders rows when the loaded window contains a blank', () => {
    const { sheetId, inspect, apply } = workbookWithBlankRow();
    const sheet = inspect();
    // The read model omits blank cells, which is what the toolbar has to read.
    expect(sheet.cells.map((cell) => cell.cell)).not.toContain('A3');
    const window = sheet.window;
    const loadedRange = `${sheetColumnName(window.columnStart)}${window.rowStart}:${sheetColumnName(window.columnStart + window.columnCount - 1)}${window.rowStart + window.rowCount - 1}`;
    const cells = new Map(sheet.cells.map((cell) => [cell.cell, cell]));
    const sorted = sheetSortValues(cells, sheetId, 'A1:B5', false, true, 0, loadedRange);
    expect(sorted).toBeTruthy();
    apply([sorted!.command]);
    expect(columnA(inspect())).toEqual(['名称', null, '橙子', '苹果', '香蕉']);
  });

  it('still refuses a selection that reaches past the loaded window', () => {
    const { sheetId, inspect } = workbookWithBlankRow();
    const sheet = inspect();
    const cells = new Map(sheet.cells.map((cell) => [cell.cell, cell]));
    expect(sheetSortValues(cells, sheetId, 'A1:A30', false, false, 0, 'A1:A20')).toBeUndefined();
  });
});
