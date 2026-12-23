import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/office/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function formatOf(document: Uint8Array): Record<string, unknown> {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    cells: Array<{ cell: string; format: Record<string, unknown> }>;
  }>;
  return sheets[0]!.cells.find((cell) => cell.cell === 'A1')!.format;
}

test('applies an up-diagonal cell border and reads it back', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setCellStyle', sheetId: 's1', cell: 'A1', diagonalBorder: 'up' }
  ]);
  expect(formatOf(saved.document)['diagonalBorder']).toBe('up');
});

test('applies a both-diagonal border and clears it with none', () => {
  const engine = new XlsxFormatEngine();
  const both = engine.apply(fixture(), [
    { type: 'setCellStyle', sheetId: 's1', cell: 'A1', diagonalBorder: 'both' }
  ]);
  expect(formatOf(both.document)['diagonalBorder']).toBe('both');
  const cleared = engine.apply(both.document, [
    { type: 'setCellStyle', sheetId: 's1', cell: 'A1', diagonalBorder: 'none' }
  ]);
  expect(formatOf(cleared.document)['diagonalBorder']).toBeUndefined();
});

test('declares diagonalBorder in the setCellStyle schema', () => {
  const engine = new XlsxFormatEngine();
  const schemas = engine.capabilities()['commandSchemas'] as Record<
    string,
    { properties: Record<string, unknown> }
  >;
  expect(schemas['setCellStyle']?.properties).toHaveProperty('diagonalBorder');
});

test('rejects an unknown diagonal direction', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setCellStyle',
        sheetId: 's1',
        cell: 'A1',
        diagonalBorder: 'sideways' as unknown as 'up'
      }
    ])
  ).toThrow();
});
