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

function columnBreaksOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    columnPageBreaks?: number[];
  }>;
  return sheets[0]!.columnPageBreaks;
}

function rowBreaksOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    rowPageBreaks?: number[];
  }>;
  return sheets[0]!.rowPageBreaks;
}

function paperSizeOf(document: Uint8Array): string | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ paperSize?: string }>;
  return sheets[0]!.paperSize;
}

test('adds and removes manual column page breaks', () => {
  const engine = new XlsxFormatEngine();
  const added = engine.apply(fixture(), [
    { type: 'setColumnPageBreak', sheetId: 's1', columns: [7, 3], enabled: true }
  ]);
  expect(columnBreaksOf(added.document)).toEqual([3, 7]);
  const part = parseZip(added.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  const xml = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(xml).toContain('<colBreaks>');
  expect(xml).toContain('id="3"');
  expect(xml).toContain('id="7"');
  const removedOne = engine.apply(added.document, [
    { type: 'setColumnPageBreak', sheetId: 's1', columns: [3], enabled: false }
  ]);
  expect(columnBreaksOf(removedOne.document)).toEqual([7]);
  const cleared = engine.apply(removedOne.document, [
    { type: 'setColumnPageBreak', sheetId: 's1', columns: [7], enabled: false }
  ]);
  expect(columnBreaksOf(cleared.document)).toBeUndefined();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setColumnPageBreak', sheetId: 's1', columns: [], enabled: true }
    ])
  ).toThrow();
});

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

test('adds breaks inside a self-closing colBreaks/rowBreaks instead of after it', () => {
  const engine = new XlsxFormatEngine();
  const column = engine.apply(fixture('<colBreaks count="0" manualBreakCount="0"/>'), [
    { type: 'setColumnPageBreak', sheetId: 's1', columns: [3], enabled: true }
  ]);
  const colXml = new TextDecoder().decode(
    readPartBytes(
      parseZip(column.document).entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!,
      createNodeHost()
    )
  );
  // The <brk> must sit inside <colBreaks>, not beside it as a worksheet child.
  expect(colXml).toContain('<colBreaks count="1" manualBreakCount="1"><brk id="3"');
  expect(columnBreaksOf(column.document)).toEqual([3]);

  const row = engine.apply(fixture('<rowBreaks count="0" manualBreakCount="0"/>'), [
    { type: 'setRowPageBreak', sheetId: 's1', rows: [4], enabled: true }
  ]);
  const rowXml = new TextDecoder().decode(
    readPartBytes(
      parseZip(row.document).entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!,
      createNodeHost()
    )
  );
  expect(rowXml).toContain('<rowBreaks count="1" manualBreakCount="1"><brk id="4"');
  expect(rowBreaksOf(row.document)).toEqual([4]);
});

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

function headerFooterOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    printHeaderFooter?: { header?: string; footer?: string };
  }>;
  return sheets[0]!.printHeaderFooter;
}

test('sets and clears the print header and footer', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPrintHeaderFooter', sheetId: 's1', header: '&C报告', footer: '&C第 &P 页' }
  ]);
  expect(headerFooterOf(saved.document)).toEqual({ header: '&C报告', footer: '&C第 &P 页' });
  const part = parseZip(saved.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  const xml = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(xml).toContain('<oddHeader>&amp;C报告</oddHeader>');
  expect(xml).toContain('<oddFooter>&amp;C第 &amp;P 页</oddFooter>');
  const updated = engine.apply(saved.document, [
    { type: 'setPrintHeaderFooter', sheetId: 's1', header: '' }
  ]);
  expect(headerFooterOf(updated.document)).toEqual({ footer: '&C第 &P 页' });
  expect(() =>
    engine.apply(fixture(), [{ type: 'setPrintHeaderFooter', sheetId: 's1' }])
  ).toThrow();
});
