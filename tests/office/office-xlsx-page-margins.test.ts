import { expect, test } from 'vitest';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(pageMargins = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${pageMargins}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function marginsOf(document: Uint8Array) {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    pageMargins?: { left: number; right: number; top: number; bottom: number };
  }>;
  return sheets[0]!.pageMargins;
}

test('sets the narrow margins, creating pageMargins when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPageMargins', sheetId: 's1', preset: 'narrow' }
  ]);
  expect(marginsOf(saved.document)).toEqual({
    left: 0.25,
    right: 0.25,
    top: 0.75,
    bottom: 0.75,
    header: 0.3,
    footer: 0.3
  });
  // CT_PageMargins requires header/footer; a freshly created element must carry
  // them or Excel treats the sheet as corrupt.
  const part = parseZip(saved.document).entries.find(
    (entry) => entry.name === 'xl/worksheets/sheet1.xml'
  )!;
  const sheet = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(sheet).toMatch(/<pageMargins[^>]*header="0\.3"/);
  expect(sheet).toMatch(/<pageMargins[^>]*footer="0\.3"/);
});

test('updates existing margins and keeps header/footer margins', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(
    fixture('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.5" footer="0.4"/>'),
    [{ type: 'setPageMargins', sheetId: 's1', preset: 'wide' }]
  );
  expect(marginsOf(saved.document)).toEqual({
    left: 1,
    right: 1,
    top: 1,
    bottom: 1,
    header: 0.5,
    footer: 0.4
  });
  const zip = parseZip(saved.document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  const sheet = new TextDecoder().decode(readPartBytes(part, createNodeHost()));
  expect(sheet).toContain('header="0.5"');
  expect(sheet).toContain('footer="0.4"');
});

test('declares setPageMargins in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageMargins');
});

test('rejects an unknown preset', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPageMargins', sheetId: 's1', preset: 'huge' as never }
    ])
  ).toThrow();
});
