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

function fitOf(document: Uint8Array): { width: number; height: number } | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    pageFit?: { width: number; height: number };
  }>;
  return sheets[0]!.pageFit;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('fits a sheet to one page wide, creating pageSetup and sheetPr when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPageFit', sheetId: 's1', width: 1, height: 0 }
  ]);
  expect(fitOf(saved.document)).toEqual({ width: 1, height: 0 });
  const xml = sheetXml(saved.document);
  expect(xml).toContain('fitToWidth="1"');
  expect(xml).toContain('fitToHeight="0"');
  expect(xml).toContain('<pageSetUpPr fitToPage="1"/>');
});

test('fit-to-page replaces a manual scale on an existing pageSetup', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<pageSetup orientation="landscape" scale="150"/>'), [
    { type: 'setPageFit', sheetId: 's1', width: 1, height: 1 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('orientation="landscape"');
  expect(xml).toContain('fitToWidth="1"');
  expect(xml).toContain('fitToHeight="1"');
  expect(xml).not.toContain('scale="150"');
  expect(xml).toContain('fitToPage="1"');
  expect(fitOf(saved.document)).toEqual({ width: 1, height: 1 });
});

test('flips an existing pageSetUpPr from off to on', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(
    fixture('<pageSetup scale="100"/>', '<sheetPr><pageSetUpPr fitToPage="0"/></sheetPr>'),
    [{ type: 'setPageFit', sheetId: 's1', width: 2, height: 0 }]
  );
  expect(sheetXml(saved.document)).toContain('fitToPage="1"');
  expect(fitOf(saved.document)).toEqual({ width: 2, height: 0 });
});

test('declares setPageFit in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageFit');
});

test('rejects zero-by-zero and out-of-range fit values', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageFit', sheetId: 's1', width: 0, height: 0 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageFit', sheetId: 's1', width: 100, height: 0 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPageFit', sheetId: 's1', width: 1.5, height: 0 }])
  ).toThrow();
});
