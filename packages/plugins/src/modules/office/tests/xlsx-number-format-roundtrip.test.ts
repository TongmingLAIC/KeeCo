import { describe, expect, it } from 'vitest';
import { OoxmlPackage } from '../../../../../office/src/ooxml-package';
import { XlsxFormatEngine } from '../../../../../office/src/xlsx-format';
import { sheetFormatPatch, sheetNumberFormat } from '../client/officeSheetEditing';

interface FormatView {
  numberFormat?: string;
  numberFormatId?: number;
}
interface CellView {
  cell: string;
  value?: string;
  rawValue?: string;
  format?: FormatView;
}
interface SheetView {
  sheetId: string;
  cells: CellView[];
}

/** The toolbar reads cells exactly as the engine inspects them; no mocks. */
function workbookWithFormats() {
  const engine = new XlsxFormatEngine();
  let document = (engine.create('格式') as { document: Uint8Array }).document;
  const sheetId = (engine.inspect(document).metadata as unknown as { sheets: SheetView[] })
    .sheets[0]!.sheetId;
  document = engine.apply(document, [
    { type: 'setTableCell', sheetId, cell: 'A1', value: '001' },
    { type: 'setCellStyle', sheetId, cell: 'A1', numberFormat: '@' },
    { type: 'setTableCell', sheetId, cell: 'B1', value: '42' },
    { type: 'setCellStyle', sheetId, cell: 'B1', numberFormat: '0.00' },
    { type: 'setTableCell', sheetId, cell: 'C1', value: '45292' }
  ] as never).document;
  const cell = (address: string) =>
    (engine.inspect(document).metadata as unknown as { sheets: SheetView[] }).sheets[0]!.cells.find(
      (item) => item.cell === address
    )!;
  return {
    sheetId,
    cell,
    apply: (commands: unknown[]) => {
      document = engine.apply(document, commands as never).document;
    }
  };
}

describe('number formats in a real workbook', () => {
  it('names a text-formatted cell and lets the format painter copy it', () => {
    const { sheetId, cell, apply } = workbookWithFormats();
    const text = cell('A1');
    // Excel keeps the built-in text format as an id and never writes `@`.
    expect(text.format).toMatchObject({ numberFormatId: 49 });
    expect(text.format?.numberFormat).toBeUndefined();
    expect(sheetNumberFormat(text.format?.numberFormatId ?? 0)).toBe('@');

    const patch = sheetFormatPatch(text.format ?? {});
    expect(patch.numberFormat).toBe('@');

    // Paint the copied format onto C1, which was General.
    apply([{ type: 'setCellStyle', sheetId, cell: 'C1', ...(patch as { numberFormat: string }) }]);
    expect(cell('C1').format).toMatchObject({ numberFormatId: 49 });
  });

  it.each([
    [41, '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)'],
    [42, '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)'],
    [43, '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)'],
    [44, '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)']
  ])('copies built-in accounting format %i without a numFmt declaration', (id, code) => {
    const engine = new XlsxFormatEngine();
    let document = (engine.create('会计格式') as { document: Uint8Array }).document;
    const inspect = () =>
      (engine.inspect(document).metadata as unknown as { sheets: SheetView[] }).sheets[0]!;
    const sheetId = inspect().sheetId;
    document = engine.apply(document, [
      { type: 'setTableCell', sheetId, cell: 'A1', value: '-1234.5' },
      { type: 'setCellStyle', sheetId, cell: 'A1', numberFormat: '@' },
      { type: 'setTableCell', sheetId, cell: 'B1', value: '42' }
    ] as never).document;
    // Replace the built-in text id with an accounting id, without adding numFmts.
    const archive = new OoxmlPackage(document);
    const styles = new TextDecoder().decode(archive.part('xl/styles.xml'));
    expect(styles).not.toMatch(/<(?:\w+:)?numFmt[ >]/);
    expect(styles).toContain('numFmtId="49"');
    document = archive.replace(
      'xl/styles.xml',
      new TextEncoder().encode(styles.replaceAll('numFmtId="49"', `numFmtId="${id}"`))
    );
    const source = inspect().cells.find((cell) => cell.cell === 'A1')!;
    expect(source.format).toMatchObject({ numberFormatId: id });
    expect(source.format?.numberFormat).toBeUndefined();
    expect(sheetNumberFormat(source.format!.numberFormatId!)).toBe(code);
    const patch = sheetFormatPatch(source.format!);
    expect(patch.numberFormat).toBe(code);
    document = engine.apply(document, [
      { type: 'setCellStyle', sheetId, cell: 'B1', ...patch }
    ] as never).document;
    expect(inspect().cells.find((cell) => cell.cell === 'B1')?.format?.numberFormat).toBe(code);
    expect(sheetFormatPatch({ numberFormatId: id, numberFormat: 'custom' })).toEqual({
      numberFormat: 'custom'
    });
  });

  it('keeps the formats the client already resolved unchanged', () => {
    const { cell } = workbookWithFormats();
    expect(cell('B1').format).toMatchObject({ numberFormatId: 2 });
    expect(sheetFormatPatch(cell('B1').format ?? {})).toMatchObject({ numberFormat: '0.00' });
    // A General cell still copies no number format, as before.
    expect(sheetFormatPatch(cell('C1').format ?? {}).numberFormat).toBeUndefined();
  });
});
