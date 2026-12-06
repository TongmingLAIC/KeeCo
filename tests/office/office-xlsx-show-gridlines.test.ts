import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(sheetViews = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}">${sheetViews}<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function gridOf(document: Uint8Array): boolean | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ showGridLines?: boolean }>;
  return sheets[0]!.showGridLines;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('hides gridlines, creating the sheetViews group when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setSheetGridlines', sheetId: 's1', show: false }
  ]);
  expect(gridOf(saved.document)).toBe(false);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('showGridLines="0"');
});

test('shows gridlines on an existing view without dropping its pane', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane xSplit="1" topLeftCell="B1" activePane="topRight" state="frozen"/></sheetView></sheetViews>'
  );
  const saved = engine.apply(source, [
    { type: 'setSheetGridlines', sheetId: 's1', show: true }
  ]);
  expect(gridOf(saved.document)).toBe(true);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('showGridLines="1"');
  expect(xml).toContain('<pane');
  expect(xml).toContain('state="frozen"');
});

test('declares setSheetGridlines in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setSheetGridlines');
});

test('rejects a non-boolean show value', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setSheetGridlines', sheetId: 's1', show: 'yes' as unknown as boolean }
    ])
  ).toThrow();
});
