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
      `<worksheet xmlns="${SHEET}">${extra}<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function flagOf(document: Uint8Array): boolean | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    autoPageBreaks?: boolean;
  }>;
  return sheets[0]!.autoPageBreaks;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('turns on automatic page breaks, creating sheetPr/pageSetUpPr when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setSheetAutoPageBreaks', sheetId: 's1', autoPageBreaks: true }
  ]);
  expect(flagOf(saved.document)).toBe(true);
  expect(sheetXml(saved.document)).toContain('autoPageBreaks="1"');
});

test('turns it off without dropping fitToPage', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture('<sheetPr><pageSetUpPr fitToPage="1" autoPageBreaks="1"/></sheetPr>');
  const saved = engine.apply(source, [
    { type: 'setSheetAutoPageBreaks', sheetId: 's1', autoPageBreaks: false }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('autoPageBreaks="0"');
  expect(xml).toContain('fitToPage="1"');
  expect(flagOf(saved.document)).toBe(false);
});

test('keeps pageSetUpPr after an existing tabColor and outlinePr', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<sheetPr><tabColor rgb="FFFF0000"/><outlinePr summaryBelow="1"/></sheetPr>'
  );
  const saved = engine.apply(source, [
    { type: 'setSheetAutoPageBreaks', sheetId: 's1', autoPageBreaks: true }
  ]);
  const xml = sheetXml(saved.document);
  // CT_SheetPr order is tabColor, outlinePr, pageSetUpPr; a plain append would
  // place the new pageSetUpPr ahead of tabColor.
  expect(xml.indexOf('<tabColor')).toBeLessThan(xml.indexOf('<outlinePr'));
  expect(xml.indexOf('<outlinePr')).toBeLessThan(xml.indexOf('<pageSetUpPr'));
});

test('declares setSheetAutoPageBreaks in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setSheetAutoPageBreaks');
});

test('rejects a non-boolean value', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setSheetAutoPageBreaks', sheetId: 's1', autoPageBreaks: 'yes' as never }
    ])
  ).toThrow();
});
