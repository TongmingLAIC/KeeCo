import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(sheetFormatPr = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}">${sheetFormatPr}<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function defaultRowHeightOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    defaultRowHeight?: number;
  }>;
  return sheets[0]!.defaultRowHeight;
}

test('sets the sheet default row height, creating sheetFormatPr when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setDefaultRowHeight', sheetId: 's1', height: 22 }
  ]);
  expect(defaultRowHeightOf(saved.document)).toBe(22);
});

test('updates an existing sheetFormatPr default row height', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<sheetFormatPr defaultRowHeight="15"/>'), [
    { type: 'setDefaultRowHeight', sheetId: 's1', height: 30 }
  ]);
  expect(defaultRowHeightOf(saved.document)).toBe(30);
});

test('declares setDefaultRowHeight in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setDefaultRowHeight');
});

test('rejects an out-of-range default row height', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setDefaultRowHeight', sheetId: 's1', height: 410 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setDefaultRowHeight', sheetId: 's1', height: -1 }])
  ).toThrow();
});
