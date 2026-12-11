import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function titlesOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    printTitles?: { rows?: string; columns?: string };
  }>;
  return sheets[0]!.printTitles;
}

function definedNamesOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  return engine.inspect(document).metadata['definedNames'] as Array<{
    name: string;
    refersTo: string;
  }>;
}

test('sets repeated rows as a workbook defined name and exposes them', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPrintTitles', sheetId: 's1', rows: '1:2' }
  ]);
  expect(titlesOf(saved.document)).toEqual({ rows: '1:2' });
  const names = definedNamesOf(saved.document);
  expect(names.some((n) => n.name === '_xlnm.Print_Titles')).toBe(true);
  expect(names.find((n) => n.name === '_xlnm.Print_Titles')!.refersTo).toContain('$1:$2');
});

test('combines rows and columns in one defined name', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPrintTitles', sheetId: 's1', rows: '1:1', columns: 'A:B' }
  ]);
  expect(titlesOf(saved.document)).toEqual({ rows: '1:1', columns: 'A:B' });
});

test('clears both titles with empty strings', () => {
  const engine = new XlsxFormatEngine();
  const set = engine.apply(fixture(), [
    { type: 'setPrintTitles', sheetId: 's1', rows: '1:1', columns: 'A:A' }
  ]);
  const cleared = engine.apply(set.document, [
    { type: 'setPrintTitles', sheetId: 's1', rows: '', columns: '' }
  ]);
  expect(titlesOf(cleared.document)).toBeUndefined();
});

test('declares setPrintTitles in capabilities and schemas', () => {
  const engine = new XlsxFormatEngine();
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('setPrintTitles');
  expect(capabilities['commandSchemas']).toHaveProperty('setPrintTitles');
});

test('rejects a malformed title range and an empty command', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPrintTitles', sheetId: 's1', rows: 'x' }])
  ).toThrow();
  expect(() => engine.apply(fixture(), [{ type: 'setPrintTitles', sheetId: 's1' }])).toThrow();
});
