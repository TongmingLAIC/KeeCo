import { describe, expect, it } from 'vitest';
import { OoxmlPackage } from '../../../../../office/src/ooxml-package';
import { scopesAuthorize } from '../../../../../office/src/review-scope';
import { XlsxFormatEngine } from '../../../../../office/src/xlsx-format';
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

  it('moves literal equals text, formulas and typed values without reinterpreting them', () => {
    const { sheetId, inspect, apply } = workbookWithBlankRow();
    apply([
      {
        type: 'setRangeValues',
        sheetId,
        range: 'A2:D3',
        values: [
          [2, '=1+2', '1.00', true],
          [1, null, 1, false]
        ]
      },
      { type: 'setCellFormula', sheetId, cell: 'B3', formula: '1+2' }
    ]);
    const before = inspect();
    const cells = new Map(before.cells.map((cell) => [cell.cell, cell]));
    const sorted = sheetSortValues(cells, sheetId, 'A2:D3', false, false, 0, 'A2:D3');
    apply([sorted!.command]);
    const after = new Map(inspect().cells.map((cell) => [cell.cell, cell]));
    expect(after.get('B3')).toMatchObject({ value: '=1+2', formula: '', valueType: 'inlineStr' });
    expect(after.get('B2')).toMatchObject({ value: '3', formula: '1+2' });
    expect(after.get('C3')).toMatchObject({ value: '1.00', valueType: 'inlineStr' });
    expect(after.get('C2')).toMatchObject({ value: '1', valueType: 'n' });
    expect(after.get('D3')).toMatchObject({ rawValue: '1', valueType: 'b' });
    expect(after.get('D2')).toMatchObject({ rawValue: '0', valueType: 'b' });
  });

  it.each([[2, 2], [1, 2], [3], [2, 3.5]].map((sourceRows) => ({ sourceRows })))(
    'refuses an invalid source row list $sourceRows',
    ({ sourceRows }) => {
      const { sheetId, inspect, apply } = workbookWithBlankRow();
      const before = inspect();
      expect(() =>
        apply([{ type: 'reorderRangeRows', sheetId, range: 'A2:B3', sourceRows }])
      ).toThrow('源行必须是所选行的一个排列。');
      expect(inspect().cells).toEqual(before.cells);
    }
  );

  it('refuses to move part of a merged cell', () => {
    const { sheetId, inspect, apply } = workbookWithBlankRow();
    apply([{ type: 'mergeCells', sheetId, range: 'B2:C2' }]);
    const before = inspect();
    expect(() =>
      apply([{ type: 'reorderRangeRows', sheetId, range: 'A2:B3', sourceRows: [3, 2] }])
    ).toThrow('区域与已有合并单元格重叠。');
    expect(inspect().cells).toEqual(before.cells);
  });

  it('only authorizes a reorder within the reviewed selection', () => {
    const scope = {
      documentId: 'doc',
      version: 1,
      digest: 'abc',
      format: 'xlsx',
      sheetId: 's1',
      range: 'B2:D4'
    };
    const reorder = { type: 'reorderRangeRows', sheetId: 's1', range: 'B2:C3', sourceRows: [3, 2] };
    expect(scopesAuthorize([scope], 'doc', 'transact', [reorder])).toBe(true);
    expect(scopesAuthorize([scope], 'doc', 'transact', [{ ...reorder, range: 'A2:C3' }])).toBe(
      false
    );
  });

  it('resolves implicit cell addresses and preserves rich text and destination styles', () => {
    const engine = new XlsxFormatEngine();
    const { document } = engine.create('sort') as { document: Uint8Array };
    const pack = new OoxmlPackage(document);
    const part = 'xl/worksheets/sheet1.xml';
    const sheetData =
      '<sheetData><row><c><v>2</v></c><c t="inlineStr"><is><r><rPr><b/></rPr><t>bold</t></r></is></c></row><row><c><v>1</v></c><c s="0"><v>12.3400</v></c></row></sheetData>';
    const xml = new TextDecoder()
      .decode(pack.part(part))
      .replace(/<sheetData>[\s\S]*?<\/sheetData>/, sheetData);
    const apply = (sheet: string) =>
      engine.apply(pack.replace(part, new TextEncoder().encode(sheet)), [
        { type: 'reorderRangeRows', sheetId: 's1', range: 'A1:B2', sourceRows: [2, 1] }
      ]);
    const sorted = new TextDecoder().decode(new OoxmlPackage(apply(xml).document).part(part));
    expect(sorted).toMatch(/<c r="B1"><v>12\.3400<\/v><\/c>/);
    expect(sorted).toContain('<r><rPr><b/></rPr><t>bold</t></r>');
    expect(sorted).toMatch(/<c [^>]*r="B2"[^>]*s="0"[^>]*><is>/);
    expect(() => apply(xml.replace('<row>', '<row xml:space="preserve">'))).toThrow(
      '行内局部 XML 上下文的单元格无法移动。'
    );
  });

  it('still refuses a selection that reaches past the loaded window', () => {
    const { sheetId, inspect } = workbookWithBlankRow();
    const sheet = inspect();
    const cells = new Map(sheet.cells.map((cell) => [cell.cell, cell]));
    expect(sheetSortValues(cells, sheetId, 'A1:A30', false, false, 0, 'A1:A20')).toBeUndefined();
  });
});
