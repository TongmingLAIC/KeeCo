import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

const engine = new XlsxFormatEngine();
const sheetXml = (content: Uint8Array): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part('xl/worksheets/sheet1.xml'));

function fixture(rows: string, cols = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}">${cols}<sheetData>${rows}</sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('groups a row range by writing outlineLevel and raising the sheet summary level', () => {
  const source = fixture('<row r="1"><c r="A1"><v>1</v></c></row><row r="2"/><row r="3"/>');
  const saved = engine.apply(source, [
    { type: 'setRowOutline', sheetId: 's1', row: '2:3', level: 1 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toMatch(/<sheetFormatPr[^>]*outlineLevelRow="1"/);
  // CT_SheetFormatProperties requires defaultRowHeight alongside the level.
  expect(xml).toMatch(/<sheetFormatPr[^>]*defaultRowHeight="15"/);
  // Existing rows 2 and 3 gain the outline level; row 1 stays ungrouped.
  expect(xml).toMatch(/<row r="2"[^>]*outlineLevel="1"/);
  expect(xml).toMatch(/<row r="3"[^>]*outlineLevel="1"/);
  expect(xml).not.toMatch(/<row r="1"[^>]*outlineLevel/);
});

test('creates missing rows with the outline level and can clear a group', () => {
  const source = fixture('<row r="1"><c r="A1"><v>1</v></c></row>');
  const grouped = engine.apply(source, [
    { type: 'setRowOutline', sheetId: 's1', row: '2:4', level: 2 }
  ]);
  const groupedXml = sheetXml(grouped.document);
  expect(groupedXml).toMatch(/<row r="2"[^>]*outlineLevel="2"/);
  expect(groupedXml).toMatch(/<row r="4"[^>]*outlineLevel="2"/);

  const cleared = engine.apply(grouped.document, [
    { type: 'setRowOutline', sheetId: 's1', row: '2:4', level: 0 }
  ]);
  const clearedXml = sheetXml(cleared.document);
  // Clearing drops the attribute entirely; an empty outlineLevel="" is invalid.
  expect(clearedXml).not.toMatch(/<row[^>]*outlineLevel/);
  expect(clearedXml).toMatch(/<row r="2"\/>/);
  expect(clearedXml).toMatch(/<row r="4"\/>/);
});

test('clearing a column group removes the attribute instead of writing an empty value', () => {
  const source = fixture(
    '<row r="1"><c r="B1"><v>1</v></c></row>',
    '<cols><col min="1" max="1" width="12"/><col min="2" max="3" outlineLevel="1"/></cols>'
  );
  const saved = engine.apply(source, [
    { type: 'setColumnOutline', sheetId: 's1', column: 'B:C', level: 0 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).not.toMatch(/<col[^>]*outlineLevel/);
  // The ungrouped range survives as a plain <col>, still without an empty attr.
  expect(xml).toMatch(/<col min="2" max="3"\/>/);
  expect(xml).toMatch(/<col min="1" max="1"[^>]*width="12"/);
});

test('groups a column range inside the cols container', () => {
  const source = fixture(
    '<row r="1"><c r="B1"><v>1</v></c></row>',
    '<cols><col min="1" max="1" width="12"/></cols>'
  );
  const saved = engine.apply(source, [
    { type: 'setColumnOutline', sheetId: 's1', column: 'B:C', level: 1 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toMatch(/<sheetFormatPr[^>]*outlineLevelCol="1"/);
  expect(xml).toMatch(/<col min="2" max="3"[^>]*outlineLevel="1"/);
  // The original column keeps its width and is not grouped.
  expect(xml).toMatch(/<col min="1" max="1"[^>]*width="12"/);
});

test('groups a mixed range of existing and missing rows without overlapping patches', () => {
  // Rows 1 and 3 exist; 2 and 4 are missing. Row 3 is both rewritten and the
  // anchor the new rows 2 (and nothing) insert before, so the emitted insert
  // must fold into row 3's replacement instead of a colliding zero-width patch.
  const source = fixture(
    '<row r="1"><c r="A1"><v>1</v></c></row><row r="3"><c r="A3"><v>3</v></c></row>'
  );
  const saved = engine.apply(source, [
    { type: 'setRowOutline', sheetId: 's1', row: '1:4', level: 1 }
  ]);
  const xml = sheetXml(saved.document);
  for (const number of [1, 2, 3, 4])
    expect(xml, `row ${number} actual: ${xml}`).toMatch(
      new RegExp(`<row r="${number}"[^>]*outlineLevel="1"`)
    );
  expect(xml.indexOf('<row r="1"')).toBeLessThan(xml.indexOf('<row r="2"'));
  expect(xml.indexOf('<row r="2"')).toBeLessThan(xml.indexOf('<row r="3"'));
  expect(xml.indexOf('<row r="3"')).toBeLessThan(xml.indexOf('<row r="4"'));
});

test('rejects an out-of-range outline level', () => {
  const source = fixture('<row r="1"/>');
  expect(() =>
    engine.apply(source, [{ type: 'setRowOutline', sheetId: 's1', row: '1', level: 9 }])
  ).toThrow();
});
