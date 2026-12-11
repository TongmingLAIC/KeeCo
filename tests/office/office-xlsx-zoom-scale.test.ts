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

function zoomOf(document: Uint8Array): number | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ zoomScale?: number }>;
  return sheets[0]!.zoomScale;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('sets the on-screen zoom, creating the sheetViews group when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setSheetZoom', sheetId: 's1', zoomScale: 150 }
  ]);
  expect(zoomOf(saved.document)).toBe(150);
  expect(sheetXml(saved.document)).toContain('zoomScale="150"');
});

test('updates zoom on an existing view without dropping its pane', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<sheetViews><sheetView workbookViewId="0" zoomScale="100"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
  );
  const saved = engine.apply(source, [{ type: 'setSheetZoom', sheetId: 's1', zoomScale: 75 }]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('zoomScale="75"');
  expect(xml).toContain('<pane');
  expect(zoomOf(saved.document)).toBe(75);
});

test('declares setSheetZoom in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setSheetZoom');
});

test('rejects an out-of-range or fractional zoom', () => {
  const engine = new XlsxFormatEngine();
  expect(() => engine.apply(fixture(), [{ type: 'setSheetZoom', sheetId: 's1', zoomScale: 5 }])).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setSheetZoom', sheetId: 's1', zoomScale: 401 }])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [{ type: 'setSheetZoom', sheetId: 's1', zoomScale: 120.5 }])
  ).toThrow();
});
