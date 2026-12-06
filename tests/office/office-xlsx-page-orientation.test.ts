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

function rowBreaksOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    rowPageBreaks?: number[];
  }>;
  return sheets[0]!.rowPageBreaks;
}

test('adds and removes manual row page breaks', () => {
  const engine = new XlsxFormatEngine();
  const added = engine.apply(fixture(), [
    { type: 'setRowPageBreak', sheetId: 's1', rows: [10, 5], enabled: true }
  ]);
  expect(rowBreaksOf(added.document)).toEqual([5, 10]);
  const part = parseZip(added.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  const xml = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(xml).toContain('<rowBreaks>');
  expect(xml).toContain('id="5"');
  expect(xml).toContain('id="10"');
  const removedOne = engine.apply(added.document, [
    { type: 'setRowPageBreak', sheetId: 's1', rows: [5], enabled: false }
  ]);
  expect(rowBreaksOf(removedOne.document)).toEqual([10]);
  const cleared = engine.apply(removedOne.document, [
    { type: 'setRowPageBreak', sheetId: 's1', rows: [10], enabled: false }
  ]);
  expect(rowBreaksOf(cleared.document)).toBeUndefined();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setRowPageBreak', sheetId: 's1', rows: [], enabled: true }])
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
