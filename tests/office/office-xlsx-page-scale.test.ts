import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(pageSetup = '', sheetPr = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}">${sheetPr}<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${pageSetup}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function scaleOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ pageScale?: number }>;
  return sheets[0]!.pageScale;
}

test('sets the print scale, creating pageSetup when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [{ type: 'setPageScale', sheetId: 's1', scale: 75 }]);
  expect(scaleOf(saved.document)).toBe(75);
});

test('updates an existing pageSetup without dropping its orientation', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<pageSetup orientation="landscape" scale="100"/>'), [
    { type: 'setPageScale', sheetId: 's1', scale: 150 }
  ]);
  expect(scaleOf(saved.document)).toBe(150);
});

test('switches from fit-to-page mode to the requested print scale', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(
    fixture(
      '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>',
      '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
    ),
    [{ type: 'setPageScale', sheetId: 's1', scale: 150 }]
  );
  const zip = parseZip(saved.document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  const sheet = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(sheet).toContain('scale="150"');
  expect(sheet).toContain('orientation="landscape"');
  expect(sheet).toContain('<pageSetUpPr fitToPage="0"/>');
  expect(sheet).not.toContain('fitToWidth=');
  expect(sheet).not.toContain('fitToHeight=');
});

test('declares setPageScale in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageScale');
});

test('rejects an out-of-range or fractional scale', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageScale', sheetId: 's1', scale: 5 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageScale', sheetId: 's1', scale: 401 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageScale', sheetId: 's1', scale: 120.5 }])
  ).toThrow();
});
