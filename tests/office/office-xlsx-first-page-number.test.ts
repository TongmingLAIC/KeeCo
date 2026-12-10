import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(pageSetup = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${pageSetup}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function firstNumberOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    firstPageNumber?: number;
  }>;
  return sheets[0]!.firstPageNumber;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('numbers the first page, creating pageSetup when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 5 }
  ]);
  expect(firstNumberOf(saved.document)).toBe(5);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('firstPageNumber="5"');
  expect(xml).toContain('useFirstPageNumber="1"');
});

test('keeps the orientation on an existing pageSetup', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<pageSetup orientation="landscape"/>'), [
    { type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 3 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('orientation="landscape"');
  expect(xml).toContain('firstPageNumber="3"');
  expect(firstNumberOf(saved.document)).toBe(3);
});

test('clears the first page number back to default numbering', () => {
  const engine = new XlsxFormatEngine();
  const numbered = engine.apply(fixture(), [
    { type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 7 }
  ]);
  const cleared = engine.apply(numbered.document, [
    { type: 'setFirstPageNumber', sheetId: 's1' }
  ]);
  expect(firstNumberOf(cleared.document)).toBeUndefined();
  const xml = sheetXml(cleared.document);
  expect(xml).not.toContain('firstPageNumber');
  expect(xml).not.toContain('useFirstPageNumber');
});

test('declares setFirstPageNumber in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setFirstPageNumber');
});

test('rejects zero, fractional and out-of-range values', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 0 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 1.5 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 10000 }
    ])
  ).toThrow();
});
