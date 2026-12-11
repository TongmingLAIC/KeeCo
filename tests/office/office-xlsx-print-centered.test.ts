import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(printOptions = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${printOptions}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function printOptionsOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    printOptions?: {
      gridLines?: boolean;
      headings?: boolean;
      horizontalCentered?: boolean;
      verticalCentered?: boolean;
    };
  }>;
  return sheets[0]!.printOptions;
}

test('centers the printed area horizontally, creating printOptions when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPrintOptions', sheetId: 's1', horizontalCentered: true }
  ]);
  expect(printOptionsOf(saved.document)).toEqual({ horizontalCentered: true });
});

test('centers both directions and keeps existing flags', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<printOptions gridLines="1"/>'), [
    { type: 'setPrintOptions', sheetId: 's1', horizontalCentered: true, verticalCentered: true }
  ]);
  expect(printOptionsOf(saved.document)).toEqual({
    gridLines: true,
    horizontalCentered: true,
    verticalCentered: true
  });
});

test('turns centering off again', () => {
  const engine = new XlsxFormatEngine();
  const on = engine.apply(fixture(), [
    { type: 'setPrintOptions', sheetId: 's1', horizontalCentered: true }
  ]);
  const off = engine.apply(on.document, [
    { type: 'setPrintOptions', sheetId: 's1', horizontalCentered: false }
  ]);
  expect(printOptionsOf(off.document)).toEqual({ horizontalCentered: false });
});

test('rejects a command with no flag or a non-boolean flag', () => {
  const engine = new XlsxFormatEngine();
  expect(() => engine.apply(fixture(), [{ type: 'setPrintOptions', sheetId: 's1' }])).toThrow();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPrintOptions', sheetId: 's1', verticalCentered: 'yes' as never }
    ])
  ).toThrow();
});
