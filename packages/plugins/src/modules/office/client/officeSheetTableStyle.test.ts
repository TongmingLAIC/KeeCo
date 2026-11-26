import { expect, it } from 'vitest';
import { sheetTableCellFormat } from './officeSheetTableStyle';
import type { XlsxSheet } from '@keeco/shared/api/types/office';

const tables: XlsxSheet['tables'] = [
  {
    name: 'Sales',
    ref: 'B5:D10',
    style: 'Custom',
    headerRows: 1,
    totalRows: 1,
    rowStripes: true,
    firstColumn: true,
    styleRules: [
      { type: 'wholeTable', size: 1, format: { textColor: '#000000' } },
      { type: 'headerRow', size: 1, format: { fillColor: '#123456', bold: true } },
      { type: 'firstRowStripe', size: 2, format: { fillColor: '#EEEEEE' } },
      { type: 'secondRowStripe', size: 1, format: { fillColor: '#FFFFFF' } },
      { type: 'firstColumn', size: 1, format: { bold: true } },
      { type: 'totalRow', size: 1, format: { border: 'thin' } }
    ]
  }
];

it('renders table headers, stripe sizes, emphasized columns and totals at their actual coordinates', () => {
  expect(sheetTableCellFormat(tables, 'C5')).toMatchObject({ fillColor: '#123456', bold: true });
  expect(sheetTableCellFormat(tables, 'C6').fillColor).toBe('#EEEEEE');
  expect(sheetTableCellFormat(tables, 'C7').fillColor).toBe('#EEEEEE');
  expect(sheetTableCellFormat(tables, 'C8').fillColor).toBe('#FFFFFF');
  expect(sheetTableCellFormat(tables, 'C9').fillColor).toBe('#EEEEEE');
  expect(sheetTableCellFormat(tables, 'B8').bold).toBe(true);
  expect(sheetTableCellFormat(tables, 'C10')).toEqual({ textColor: '#000000', border: 'thin' });
  expect(sheetTableCellFormat(tables, 'A5')).toEqual({});
  expect(sheetTableCellFormat(tables, 'B11')).toEqual({});
});

it('honors disabled stripes and headerless tables', () => {
  const plain = tables.map((table) => ({ ...table, headerRows: 0, rowStripes: false }));
  expect(sheetTableCellFormat(plain, 'C5')).toEqual({ textColor: '#000000' });
});
