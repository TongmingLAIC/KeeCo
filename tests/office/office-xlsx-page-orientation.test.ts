import { expect, test } from 'vitest';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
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

function orientationOf(document: Uint8Array): string | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    pageOrientation?: string;
  }>;
  return sheets[0]!.pageOrientation;
}

test('sets the print orientation, creating pageSetup when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPageOrientation', sheetId: 's1', orientation: 'landscape' }
  ]);
  expect(orientationOf(saved.document)).toBe('landscape');
});

test('updates an existing pageSetup without dropping its paper size', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture('<pageSetup paperSize="9" orientation="portrait"/>'), [
    { type: 'setPageOrientation', sheetId: 's1', orientation: 'landscape' }
  ]);
  const zip = parseZip(saved.document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  const sheet = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(orientationOf(saved.document)).toBe('landscape');
  expect(sheet).toContain('paperSize="9"');
});

test('declares setPageOrientation in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageOrientation');
});

function paperSizeOf(document: Uint8Array): string | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ paperSize?: string }>;
  return sheets[0]!.paperSize;
}

test('sets the paper size, creating pageSetup when absent and keeping orientation', () => {
  const engine = new XlsxFormatEngine();
  const a3 = engine.apply(fixture('<pageSetup orientation="landscape"/>'), [
    { type: 'setPaperSize', sheetId: 's1', paperSize: 'A3' }
  ]);
  expect(paperSizeOf(a3.document)).toBe('A3');
  expect(orientationOf(a3.document)).toBe('landscape');
  const part = parseZip(a3.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  expect(new TextDecoder().decode(readPartBytes(part, createNodeHost()))).toContain(
    'paperSize="8"'
  );
  const legal = engine.apply(fixture(), [
    { type: 'setPaperSize', sheetId: 's1', paperSize: 'Legal' }
  ]);
  expect(paperSizeOf(legal.document)).toBe('Legal');
});

test('rejects an unknown paper size', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPaperSize', sheetId: 's1', paperSize: 'A2' as never }])
  ).toThrow();
});

test('rejects an unknown orientation', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPageOrientation', sheetId: 's1', orientation: 'diagonal' as never }
    ])
  ).toThrow();
});
