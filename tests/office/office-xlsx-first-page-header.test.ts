import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(extra = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function flagOf(document: Uint8Array): boolean | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    printDifferentFirst?: boolean;
  }>;
  return sheets[0]!.printDifferentFirst;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('turns on a distinct first-page header, creating headerFooter when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setHeaderFooterFirstPage', sheetId: 's1', differentFirst: true }
  ]);
  expect(flagOf(saved.document)).toBe(true);
  expect(sheetXml(saved.document)).toContain('differentFirst="1"');
});

test('turns it off without dropping existing header text', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<headerFooter differentFirst="1"><oddHeader>Report</oddHeader></headerFooter>'
  );
  const saved = engine.apply(source, [
    { type: 'setHeaderFooterFirstPage', sheetId: 's1', differentFirst: false }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('differentFirst="0"');
  expect(xml).toContain('<oddHeader>Report</oddHeader>');
  expect(flagOf(saved.document)).toBe(false);
});

test('writing header text into a self-closing headerFooter keeps its flags', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture('<headerFooter differentFirst="1" scaleWithDoc="0"/>');
  const saved = engine.apply(source, [
    { type: 'setPrintHeaderFooter', sheetId: 's1', header: 'Report' }
  ]);
  const xml = sheetXml(saved.document);
  // Rebuilding the self-closing tag must not drop differentFirst/scaleWithDoc.
  expect(xml).toContain('differentFirst="1"');
  expect(xml).toContain('scaleWithDoc="0"');
  expect(xml).toContain('<oddHeader>Report</oddHeader>');
  expect(flagOf(saved.document)).toBe(true);
});

test('inserts oddHeader/oddFooter before an existing even/first sibling', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<headerFooter differentOddEven="1"><evenHeader>Even</evenHeader><evenFooter>E</evenFooter></headerFooter>'
  );
  const saved = engine.apply(source, [
    { type: 'setPrintHeaderFooter', sheetId: 's1', header: 'Odd', footer: 'F' }
  ]);
  const xml = sheetXml(saved.document);
  // CT_HeaderFooter orders oddHeader, oddFooter, evenHeader, evenFooter.
  expect(xml.indexOf('<oddHeader>')).toBeLessThan(xml.indexOf('<oddFooter>'));
  expect(xml.indexOf('<oddFooter>')).toBeLessThan(xml.indexOf('<evenHeader>'));
});

test('declares setHeaderFooterFirstPage in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setHeaderFooterFirstPage');
});

test('rejects a non-boolean value', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setHeaderFooterFirstPage', sheetId: 's1', differentFirst: 'yes' as never }
    ])
  ).toThrow();
});
