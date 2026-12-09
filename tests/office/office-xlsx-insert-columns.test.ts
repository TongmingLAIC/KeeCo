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
const workbookXml = (content: Uint8Array): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part('xl/workbook.xml'));

interface SheetView {
  rowCount?: number;
  columnCount?: number;
  rowHeights?: Record<number, number>;
  columnWidths?: Record<string, number>;
  columnPageBreaks?: number[];
  autoFilter?: string;
  filterColumns?: { colId: number; values: string[] }[];
  mergedCells?: string[];
}

function sheetView(document: Uint8Array): SheetView {
  const sheets = engine.inspect(document).metadata['sheets'] as SheetView[];
  return sheets[0]!;
}

function fixture(rows: string, extra = '', cols = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><dimension ref="A1:D3"/>${cols}<sheetData>${rows}</sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

const threeRows =
  '<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c></row>' +
  '<row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>6</v></c><c r="C2"><v>7</v></c><c r="D2"><v>8</v></c></row>' +
  '<row r="3"><c r="A3"><v>9</v></c><c r="B3"><v>10</v></c><c r="C3"><v>11</v></c><c r="D3"><v>12</v></c></row>';

test('shifts cells at and right of the insert, keeping rows and row heights', () => {
  const saved = engine.apply(fixture(threeRows), [
    { type: 'insertColumns', sheetId: 's1', atCol: 2, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // Column A stays; B..D move two columns right (B→D, C→E, D→F). Row numbers stay.
  expect(xml).toContain(
    '<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c><c r="D1"><v>2</v></c>'
  );
  expect(xml).toContain('<c r="E1"><v>3</v></c><c r="F1"><v>4</v></c>');
  expect(xml).toContain(
    '<row r="2"><c r="A2"><v>5</v></c><c r="D2"><v>6</v></c><c r="E2"><v>7</v></c><c r="F2"><v>8</v></c></row>'
  );
  expect(xml).not.toContain('<c r="B1"');
  // The dimension grows to the new last column (F).
  expect(xml).toContain('<dimension ref="A1:F3"/>');
  const view = sheetView(saved.document);
  expect(view.rowHeights?.[1]).toBe(30);
  expect(view.columnCount).toBe(6);
});

test('splits a column-width range that straddles the insert', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '',
      '<cols><col min="1" max="1" width="12"/><col min="2" max="3" width="20"/></cols>'
    ),
    [{ type: 'insertColumns', sheetId: 's1', atCol: 3, count: 2 }]
  );
  const xml = sheetXml(saved.document);
  // Column 1 keeps its width; the 2:3 range splits into 2:2 (left) + 5:5 (right).
  expect(xml).toContain('<col min="1" max="1" width="12"/>');
  expect(xml).toContain('<col min="2" max="2" width="20"/>');
  expect(xml).toContain('<col min="5" max="5" width="20"/>');
  expect(xml).not.toContain('<col min="2" max="3"');
  const view = sheetView(saved.document);
  expect(view.columnWidths?.['B']).toBe(20);
  expect(view.columnWidths?.['E']).toBe(20);
});

test('shifts merged ranges below the insert and leaves those left untouched', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '<mergeCells count="2"><mergeCell ref="A1:B1"/><mergeCell ref="C3:D3"/></mergeCells>'
    ),
    [{ type: 'insertColumns', sheetId: 's1', atCol: 3, count: 2 }]
  );
  // A1:B1 sits left of column 3 and is unchanged; C3:D3 moves to E3:F3.
  expect(sheetView(saved.document).mergedCells).toEqual(['A1:B1', 'E3:F3']);
});

test('shifts a column page break at or right of the insert', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '<colBreaks count="2" manualBreakCount="2"><brk id="2" max="1048576" man="1"/><brk id="3" max="1048576" man="1"/></colBreaks>'
    ),
    [{ type: 'insertColumns', sheetId: 's1', atCol: 3, count: 2 }]
  );
  expect(sheetView(saved.document).columnPageBreaks).toEqual([2, 5]);
});

test('grows an auto filter that straddles the insert and keeps its filter name in step', () => {
  const saved = engine.apply(fixture(threeRows, '<autoFilter ref="A1:C3"/>'), [
    { type: 'insertColumns', sheetId: 's1', atCol: 2, count: 2 }
  ]);
  expect(sheetView(saved.document).autoFilter).toBe('A1:E3');
  expect(workbookXml(saved.document)).toContain(
    '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Data\'!$A$1:$E$3</definedName>'
  );
});

test('re-bases a filter column offset when the insert lands inside the filtered range', () => {
  const extra =
    '<autoFilter ref="A1:D3"><filterColumn colId="2"><filters><filter val="3"/></filters></filterColumn></autoFilter>';
  // The filter is on column C (absolute 3, colId 2). Inserting one column at C pushes it
  // to D; the range still starts at A, so its relative offset becomes 3.
  const inside = engine.apply(fixture(threeRows, extra), [
    { type: 'insertColumns', sheetId: 's1', atCol: 2, count: 1 }
  ]);
  expect(sheetView(inside.document).autoFilter).toBe('A1:E3');
  expect(sheetView(inside.document).filterColumns).toEqual([{ colId: 3, values: ['3'] }]);
  // Inserting left of the range start moves range and column together: offset is unchanged.
  const before = engine.apply(fixture(threeRows, extra), [
    { type: 'insertColumns', sheetId: 's1', atCol: 1, count: 1 }
  ]);
  expect(sheetView(before.document).autoFilter).toBe('B1:E3');
  expect(sheetView(before.document).filterColumns).toEqual([{ colId: 2, values: ['3'] }]);
  // Inserting right of the filtered column leaves the offset alone.
  const after = engine.apply(fixture(threeRows, extra), [
    { type: 'insertColumns', sheetId: 's1', atCol: 4, count: 1 }
  ]);
  expect(sheetView(after.document).autoFilter).toBe('A1:E3');
  expect(sheetView(after.document).filterColumns).toEqual([{ colId: 2, values: ['3'] }]);
});

test('shifts conditional-format, validation and hyperlink references on their open tags', () => {
  const extra =
    '<conditionalFormatting sqref="A1:B2"><cfRule type="cellIs" priority="1" operator="greaterThan"/></conditionalFormatting>' +
    '<conditionalFormatting sqref="B3:C3"><cfRule type="cellIs" priority="2" operator="greaterThan"/></conditionalFormatting>' +
    '<dataValidations count="1"><dataValidation sqref="D3" type="whole"/></dataValidations>' +
    '<hyperlinks><hyperlink ref="C3" r:id="rId3" display="x"/></hyperlinks>';
  const saved = engine.apply(fixture(threeRows, extra), [
    { type: 'insertColumns', sheetId: 's1', atCol: 3, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // A1:B2 sits left of column 3 and is untouched.
  expect(xml).toContain('<conditionalFormatting sqref="A1:B2">');
  // B3:C3 straddles column 3 and grows to B3:E3; the validation (D3) and
  // hyperlink (C3) move the same way.
  expect(xml).toContain('<conditionalFormatting sqref="B3:E3">');
  expect(xml).toContain('<dataValidation sqref="F3"');
  expect(xml).toContain('<hyperlink ref="E3"');
});

test('appending past the last column leaves existing cells in place', () => {
  const saved = engine.apply(fixture(threeRows), [
    { type: 'insertColumns', sheetId: 's1', atCol: 5, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain(
    '<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c></row>'
  );
  // Inserting right of the used range moves nothing, so the dimension is unchanged.
  expect(xml).toContain('<dimension ref="A1:D3"/>');
  expect(sheetView(saved.document).columnCount).toBe(4);
});

test('refuses inline reference formulas and internal hyperlink targets without changing bytes', () => {
  for (const extra of [
    '<conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>A1&gt;0</formula></cfRule></conditionalFormatting>',
    '<dataValidations count="1"><dataValidation sqref="A1" type="custom"><formula1>A1&gt;0</formula1></dataValidation></dataValidations>',
    '<hyperlinks><hyperlink ref="A1" location="Data!A1"/></hyperlinks>'
  ]) {
    const document = fixture(threeRows, extra);
    const original = document.slice();
    expect(() =>
      engine.apply(document, [{ type: 'insertColumns', sheetId: 's1', atCol: 1, count: 1 }])
    ).toThrow();
    expect(document).toEqual(original);
  }
});

test('refuses a sheet that carries a formula and leaves the bytes untouched', () => {
  const withFormula = engine.apply(fixture(threeRows), [
    { type: 'setCellFormula', sheetId: 's1', cell: 'B2', formula: 'A1+A2' }
  ]);
  const original = withFormula.document.slice();
  expect(() =>
    engine.apply(withFormula.document, [
      { type: 'insertColumns', sheetId: 's1', atCol: 2, count: 1 }
    ])
  ).toThrow(/包含公式/);
  expect(withFormula.document).toEqual(original);
});

test('refuses a workbook with a print area', () => {
  const withArea = engine.apply(fixture(threeRows), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:D3' }
  ]);
  const original = withArea.document.slice();
  expect(() =>
    engine.apply(withArea.document, [{ type: 'insertColumns', sheetId: 's1', atCol: 2, count: 1 }])
  ).toThrow(/命名区域或打印区域/);
  expect(withArea.document).toEqual(original);
});

test('rejects an out-of-range atCol or count', () => {
  for (const command of [
    { type: 'insertColumns', sheetId: 's1', atCol: 0, count: 1 },
    { type: 'insertColumns', sheetId: 's1', atCol: 16_385, count: 1 },
    { type: 'insertColumns', sheetId: 's1', atCol: 1, count: 0 }
  ])
    expect(() => engine.apply(fixture(threeRows), [command])).toThrow();
});

test('rejects an insert that would push columns past the sheet limit', () => {
  expect(() =>
    engine.apply(fixture(threeRows), [
      { type: 'insertColumns', sheetId: 's1', atCol: 1, count: 16_381 }
    ])
  ).toThrow(/边界/);
});

test('declares insertColumns in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('insertColumns');
  expect(capabilities['commandSchemas']).toHaveProperty('insertColumns');
});
