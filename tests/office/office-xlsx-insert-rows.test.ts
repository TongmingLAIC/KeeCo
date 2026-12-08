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

interface SheetView {
  rowCount?: number;
  rowHeights?: Record<number, number>;
  rowPageBreaks?: number[];
  autoFilter?: string;
  mergedCells?: string[];
}

function sheetView(document: Uint8Array): SheetView {
  const sheets = engine.inspect(document).metadata['sheets'] as SheetView[];
  return sheets[0]!;
}

function workbookXml(document: Uint8Array): string {
  return new TextDecoder().decode(new OoxmlPackage(document).part('xl/workbook.xml'));
}

function fixture(rows: string, extra = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><dimension ref="A1:B5"/><sheetData>${rows}</sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

const fiveRows =
  '<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row>' +
  '<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>4</v></c></row>' +
  '<row r="3"><c r="A3"><v>5</v></c><c r="B3"><v>6</v></c></row>' +
  '<row r="4"><c r="A4"><v>7</v></c><c r="B4"><v>8</v></c></row>' +
  '<row r="5"><c r="A5"><v>9</v></c><c r="B5"><v>10</v></c></row>';

test('shifts rows at and below the insert point, keeping row attributes and cell bytes', () => {
  const saved = engine.apply(fixture(fiveRows), [
    { type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // Rows 1 and 2 stay put; the tall row 1 keeps its height.
  expect(xml).toContain('<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c>');
  expect(xml).toContain('<row r="2"><c r="A2"><v>3</v></c>');
  // Old rows 3..5 move down by two and their cell references follow.
  expect(xml).toContain('<row r="5"><c r="A5"><v>5</v></c><c r="B5"><v>6</v></c></row>');
  expect(xml).toContain('<row r="7"><c r="A7"><v>9</v></c><c r="B7"><v>10</v></c></row>');
  expect(xml).not.toContain('<row r="3">');
  expect(xml).not.toContain('<row r="4">');
  // The dimension range grows to the new last row.
  expect(xml).toContain('<dimension ref="A1:B7"/>');
  // Row heights re-read at their shifted positions.
  const view = sheetView(saved.document);
  expect(view.rowHeights?.[1]).toBe(30);
  expect(view.rowCount).toBe(7);
});

test('shifts merged ranges below the insert and leaves those above untouched', () => {
  const saved = engine.apply(
    fixture(
      fiveRows,
      '<mergeCells count="2"><mergeCell ref="C1:D1"/><mergeCell ref="C5:D5"/></mergeCells>'
    ),
    [{ type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 }]
  );
  expect(sheetView(saved.document).mergedCells).toEqual(['C1:D1', 'C7:D7']);
});

test('shifts a page break at or below the insert', () => {
  const saved = engine.apply(
    fixture(
      fiveRows,
      '<rowBreaks count="2" manualBreakCount="2"><brk id="2" max="16383" man="1"/><brk id="3" max="16383" man="1"/></rowBreaks>'
    ),
    [{ type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 }]
  );
  expect(sheetView(saved.document).rowPageBreaks).toEqual([2, 5]);
});

test('grows an auto filter that straddles the insert and keeps its filter name in step', () => {
  const saved = engine.apply(fixture(fiveRows, '<autoFilter ref="A1:B5"/>'), [
    { type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  expect(sheetView(saved.document).autoFilter).toBe('A1:B7');
  expect(workbookXml(saved.document)).toContain(
    '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Data\'!$A$1:$B$7</definedName>'
  );
});

test('shifts conditional-format, validation and hyperlink references on their open tags', () => {
  const extra =
    '<conditionalFormatting sqref="A1:B2"><cfRule type="cellIs" priority="1" operator="greaterThan"/></conditionalFormatting>' +
    '<conditionalFormatting sqref="A4:B4"><cfRule type="cellIs" priority="2" operator="greaterThan"/></conditionalFormatting>' +
    '<dataValidations count="1"><dataValidation sqref="A5" type="whole"/></dataValidations>' +
    '<hyperlinks><hyperlink ref="A4" r:id="rId3" display="x"/></hyperlinks>';
  const saved = engine.apply(fixture(fiveRows, extra), [
    { type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // A1:B2 sits above the insert and is untouched.
  expect(xml).toContain('<conditionalFormatting sqref="A1:B2">');
  // A4:B4 moves to A6:B6; the validation and hyperlink shift the same way.
  expect(xml).toContain('<conditionalFormatting sqref="A6:B6">');
  expect(xml).toContain('<dataValidation sqref="A7"');
  expect(xml).toContain('<hyperlink ref="A6"');
});

test('appending past the last row leaves existing cells in place', () => {
  const saved = engine.apply(fixture(fiveRows), [
    { type: 'insertRows', sheetId: 's1', atRow: 6, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c>');
  expect(xml).toContain('<row r="5"><c r="A5"><v>9</v></c><c r="B5"><v>10</v></c></row>');
  // Inserting below the used range moves nothing, so the dimension is unchanged.
  expect(xml).toContain('<dimension ref="A1:B5"/>');
  expect(sheetView(saved.document).rowCount).toBe(5);
});

test('refuses inline reference formulas and internal hyperlink targets without changing bytes', () => {
  for (const extra of [
    '<conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>A1&gt;0</formula></cfRule></conditionalFormatting>',
    '<dataValidations count="1"><dataValidation sqref="A1" type="custom"><formula1>A1&gt;0</formula1></dataValidation></dataValidations>',
    '<hyperlinks><hyperlink ref="A1" location="Data!A1"/></hyperlinks>'
  ]) {
    const document = fixture(fiveRows, extra);
    const original = document.slice();
    expect(() =>
      engine.apply(document, [{ type: 'insertRows', sheetId: 's1', atRow: 1, count: 1 }])
    ).toThrow();
    expect(document).toEqual(original);
  }
});

test('refuses a sheet that carries a formula and leaves the bytes untouched', () => {
  const withFormula = engine.apply(fixture(fiveRows), [
    { type: 'setCellFormula', sheetId: 's1', cell: 'B2', formula: 'A1+A2' }
  ]);
  const original = withFormula.document.slice();
  expect(() =>
    engine.apply(withFormula.document, [{ type: 'insertRows', sheetId: 's1', atRow: 3, count: 1 }])
  ).toThrow(/包含公式/);
  expect(withFormula.document).toEqual(original);
});

test('refuses a workbook with a print area', () => {
  const withArea = engine.apply(fixture(fiveRows), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:B5' }
  ]);
  const original = withArea.document.slice();
  expect(() =>
    engine.apply(withArea.document, [{ type: 'insertRows', sheetId: 's1', atRow: 3, count: 1 }])
  ).toThrow(/命名区域或打印区域/);
  expect(withArea.document).toEqual(original);
});

test('rejects an out-of-range atRow or count', () => {
  for (const command of [
    { type: 'insertRows', sheetId: 's1', atRow: 0, count: 1 },
    { type: 'insertRows', sheetId: 's1', atRow: 1_048_577, count: 1 },
    { type: 'insertRows', sheetId: 's1', atRow: 1, count: 0 }
  ])
    expect(() => engine.apply(fixture(fiveRows), [command])).toThrow();
});

test('rejects an insert that would push rows past the sheet limit', () => {
  expect(() =>
    engine.apply(fixture(fiveRows), [
      { type: 'insertRows', sheetId: 's1', atRow: 1, count: 1_048_573 }
    ])
  ).toThrow(/边界/);
});

test('declares insertRows in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('insertRows');
  expect(capabilities['commandSchemas']).toHaveProperty('insertRows');
});
