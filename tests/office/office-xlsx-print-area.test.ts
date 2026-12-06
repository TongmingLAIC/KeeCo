import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(workbookExtra = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets>${workbookExtra}</workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function printAreaOf(document: Uint8Array): string | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ printArea?: string }>;
  return sheets[0]!.printArea;
}

function definedNamesOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  return engine.inspect(document).metadata['definedNames'] as Array<{
    name: string;
    refersTo: string;
  }>;
}

test('sets a print area as a workbook defined name and exposes it on the sheet', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:D20' }
  ]);
  expect(printAreaOf(saved.document)).toBe('A1:D20');
  expect(definedNamesOf(saved.document).some((n) => n.name === '_xlnm.Print_Area')).toBe(true);
});

test('replaces an existing print area rather than appending a second name', () => {
  const engine = new XlsxFormatEngine();
  const once = engine.apply(fixture(), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:B2' }
  ]);
  const twice = engine.apply(once.document, [
    { type: 'setPrintArea', sheetId: 's1', range: 'C3:F10' }
  ]);
  expect(printAreaOf(twice.document)).toBe('C3:F10');
  expect(definedNamesOf(twice.document).filter((n) => n.name === '_xlnm.Print_Area').length).toBe(
    1
  );
});

test('clears the print area with an empty range', () => {
  const engine = new XlsxFormatEngine();
  const set = engine.apply(fixture(), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:D20' }
  ]);
  const cleared = engine.apply(set.document, [{ type: 'setPrintArea', sheetId: 's1', range: '' }]);
  expect(printAreaOf(cleared.document)).toBeUndefined();
});

test('declares setPrintArea in capabilities and schemas', () => {
  const engine = new XlsxFormatEngine();
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('setPrintArea');
  expect(capabilities['commandSchemas']).toHaveProperty('setPrintArea');
});

test('rejects a malformed range', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPrintArea', sheetId: 's1', range: 'not-a-range' }])
  ).toThrow();
});
