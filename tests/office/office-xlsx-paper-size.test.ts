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

function paperOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ pagePaperSize?: number }>;
  return sheets[0]!.pagePaperSize;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('sets the paper size, creating the pageSetup element when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPagePaperSize', sheetId: 's1', paperSize: 9 }
  ]);
  expect(paperOf(saved.document)).toBe(9);
  expect(sheetXml(saved.document)).toContain('paperSize="9"');
});

test('updates the paper size without dropping orientation or scale', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture('<pageSetup orientation="landscape" scale="150" paperSize="1"/>');
  const saved = engine.apply(source, [{ type: 'setPagePaperSize', sheetId: 's1', paperSize: 8 }]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('paperSize="8"');
  expect(xml).toContain('orientation="landscape"');
  expect(xml).toContain('scale="150"');
  expect(paperOf(saved.document)).toBe(8);
});

test('declares setPagePaperSize in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPagePaperSize');
});

test('rejects an out-of-range paper size', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPagePaperSize', sheetId: 's1', paperSize: 999 }])
  ).toThrow();
});
