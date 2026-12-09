import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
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

function defaultColumnWidthOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    defaultColumnWidth?: number;
  }>;
  return sheets[0]!.defaultColumnWidth;
}

test('sets the sheet default column width, creating sheetFormatPr when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setDefaultColumnWidth', sheetId: 's1', width: 12 }
  ]);
  expect(defaultColumnWidthOf(saved.document)).toBe(12);
  // CT_SheetFormatProperties requires defaultRowHeight; a new sheetFormatPr must
  // carry it or Excel treats the sheet as corrupt.
  const part = parseZip(saved.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  const xml = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(xml).toMatch(/<sheetFormatPr[^>]*defaultRowHeight="15"/);
});

test('updates an existing sheetFormatPr default column width', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<sheetFormatPr defaultColWidth="8.43"/>'), [
    { type: 'setDefaultColumnWidth', sheetId: 's1', width: 20 }
  ]);
  expect(defaultColumnWidthOf(saved.document)).toBe(20);
});

test('declares setDefaultColumnWidth in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setDefaultColumnWidth');
});

test('rejects an out-of-range default column width', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setDefaultColumnWidth', sheetId: 's1', width: 256 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setDefaultColumnWidth', sheetId: 's1', width: -1 }])
  ).toThrow();
});
