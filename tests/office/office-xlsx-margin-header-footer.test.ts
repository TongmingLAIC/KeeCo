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

function marginsOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    pageMargins?: { header?: number; footer?: number; left?: number };
  }>;
  return sheets[0]!.pageMargins;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('sets header/footer distance, creating pageMargins with default body margins', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: 0.5, footer: 0.5 }
  ]);
  expect(marginsOf(saved.document)).toEqual({
    left: 0.7,
    right: 0.7,
    top: 0.75,
    bottom: 0.75,
    header: 0.5,
    footer: 0.5
  });
  const xml = sheetXml(saved.document);
  expect(xml).toContain('header="0.5"');
  expect(xml).toContain('footer="0.5"');
});

test('keeps the existing body margins when changing the header/footer distance', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<pageMargins left="0.25" right="0.25" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
  );
  const saved = engine.apply(source, [
    { type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: 0.75, footer: 0.75 }
  ]);
  const margins = marginsOf(saved.document);
  expect(margins?.left).toBe(0.25);
  expect(margins?.header).toBe(0.75);
  expect(margins?.footer).toBe(0.75);
});

test('declares setPageMarginsHeaderFooter in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageMarginsHeaderFooter');
});

test('rejects a negative or out-of-range distance', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: -1, footer: 0.5 }
    ])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: 0.5, footer: 'x' as never }
    ])
  ).toThrow();
});
