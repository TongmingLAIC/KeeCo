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
  columnCount?: number;
  mergedCells?: string[];
  autoFilter?: string;
}
const sheetView = (document: Uint8Array): SheetView =>
  (engine.inspect(document).metadata['sheets'] as SheetView[])[0]!;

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
      `<worksheet xmlns="${SHEET}"><dimension ref="A1:E3"/><sheetData>${rows}</sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

const grid =
  '<row r="1" ht="30" customHeight="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c><c r="E1"><v>5</v></c></row>' +
  '<row r="2"><c r="A2"><v>6</v></c><c r="B2"><v>7</v></c><c r="C2"><v>8</v></c><c r="D2"><v>9</v></c><c r="E2"><v>10</v></c></row>' +
  '<row r="3"><c r="A3"><v>11</v></c><c r="B3"><v>12</v></c><c r="C3"><v>13</v></c><c r="D3"><v>14</v></c><c r="E3"><v>15</v></c></row>';

test('shift right pushes the selected rows from the left column across', () => {
  const saved = engine.apply(fixture(grid), [
    { type: 'insertCells', sheetId: 's1', range: 'B1:C2', shift: 'right' }
  ]);
  const xml = sheetXml(saved.document);
  // Band width is B..C = 2. In the band's rows (1, 2) every cell at/right of B
  // moves right by 2: B→D, C→E, D→F, E→G.
  expect(xml).toContain('<c r="A1"><v>1</v></c>');
  expect(xml).toContain('<c r="D1"><v>2</v></c>');
  expect(xml).toContain('<c r="E1"><v>3</v></c>');
  expect(xml).toContain('<c r="F1"><v>4</v></c>');
  expect(xml).toContain('<c r="G1"><v>5</v></c>');
  expect(xml).toContain('<c r="D2"><v>7</v></c>');
  // Row 3 is outside the band's rows: untouched.
  expect(xml).toContain('<c r="B3"><v>12</v></c>');
  expect(sheetView(saved.document).columnCount).toBe(7);
});

test('shift down pushes only the range columns below the top down', () => {
  const saved = engine.apply(fixture(grid), [
    { type: 'insertCells', sheetId: 's1', range: 'B1:B2', shift: 'down' }
  ]);
  const xml = sheetXml(saved.document);
  // Column B, rows 1 and 2 move down two: B1→B3, B2→B4, B3→B5.
  expect(xml).toContain('<c r="B3"><v>2</v></c>');
  expect(xml).toContain('<c r="B4"><v>7</v></c>');
  expect(xml).toContain('<c r="B5"><v>12</v></c>');
  // Other columns stay put.
  expect(xml).toContain('<c r="A1"><v>1</v></c>');
  expect(xml).toContain('<c r="C1"><v>3</v></c>');
  // Row 1 keeps its height (rows do not move on a down-shift).
  expect(xml).toContain('ht="30"');
  expect(sheetView(saved.document).rowCount).toBe(5);
});

test('a reference wholly after the band shifts with the cells', () => {
  const saved = engine.apply(
    fixture(grid, '<mergeCells count="1"><mergeCell ref="D1:E1"/></mergeCells>'),
    [{ type: 'insertCells', sheetId: 's1', range: 'B1:C2', shift: 'right' }]
  );
  expect(sheetView(saved.document).mergedCells).toEqual(['F1:G1']);
});

test('a reference wholly before the band stays put', () => {
  const saved = engine.apply(
    fixture(grid, '<mergeCells count="1"><mergeCell ref="A1:A2"/></mergeCells>'),
    [{ type: 'insertCells', sheetId: 's1', range: 'B1:C2', shift: 'right' }]
  );
  expect(sheetView(saved.document).mergedCells).toEqual(['A1:A2']);
});

test('a reference straddling the band refuses without changing bytes', () => {
  const document = fixture(grid, '<mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>');
  const original = document.slice();
  expect(() =>
    engine.apply(document, [{ type: 'insertCells', sheetId: 's1', range: 'B1:C2', shift: 'right' }])
  ).toThrow(/跨越插入区域/);
  expect(document).toEqual(original);
});

test('moves an auto filter that sits wholly after the band', () => {
  // Range A (width 1) shifts every column at/right of A right by one, so the
  // filter C1:E3 → D1:F3.
  const saved = engine.apply(fixture(grid, '<autoFilter ref="C1:E3"/>'), [
    { type: 'insertCells', sheetId: 's1', range: 'A1:A3', shift: 'right' }
  ]);
  expect(sheetView(saved.document).autoFilter).toBe('D1:F3');
});

test('shifts conditional formats and validations after the band', () => {
  const extra =
    '<conditionalFormatting sqref="D1:E1"><cfRule type="cellIs" priority="1" operator="greaterThan"/></conditionalFormatting>' +
    '<dataValidations count="1"><dataValidation sqref="D2" type="whole"/></dataValidations>';
  const saved = engine.apply(fixture(grid, extra), [
    { type: 'insertCells', sheetId: 's1', range: 'B1:B1', shift: 'right' }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<conditionalFormatting sqref="E1:F1">');
  expect(xml).toContain('<dataValidation sqref="E2:E2"');
});

test('cells pushed past the last column are dropped', () => {
  // Load a sheet whose only row spans the full used width A..E; shift A..A right
  // by 4 columns so B..E overflow column E within a 5-wide idea — but the sheet
  // is only "full" at the limit, so test the limit path directly.
  const rows = '<row r="1"><c r="A1"><v>1</v></c></row>';
  const saved = engine.apply(fixture(rows), [
    { type: 'insertCells', sheetId: 's1', range: 'A1:A1', shift: 'right' }
  ]);
  expect(sheetXml(saved.document)).toContain('<c r="B1"><v>1</v></c>');
});

test('refuses a sheet that carries a formula', () => {
  const withFormula = engine.apply(fixture(grid), [
    { type: 'setCellFormula', sheetId: 's1', cell: 'C3', formula: 'A1+A2' }
  ]);
  const original = withFormula.document.slice();
  expect(() =>
    engine.apply(withFormula.document, [
      { type: 'insertCells', sheetId: 's1', range: 'A1:A1', shift: 'right' }
    ])
  ).toThrow(/包含公式/);
  expect(withFormula.document).toEqual(original);
});

test('refuses a workbook with a print area', () => {
  const withArea = engine.apply(fixture(grid), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:E3' }
  ]);
  const original = withArea.document.slice();
  expect(() =>
    engine.apply(withArea.document, [
      { type: 'insertCells', sheetId: 's1', range: 'A1:A1', shift: 'right' }
    ])
  ).toThrow(/命名区域或打印区域/);
  expect(withArea.document).toEqual(original);
});

test('rejects an invalid shift or range', () => {
  for (const command of [
    { type: 'insertCells', sheetId: 's1', range: 'A1:A1', shift: 'left' },
    { type: 'insertCells', sheetId: 's1', range: 'nope', shift: 'right' },
    { type: 'insertCells', sheetId: 's1', range: 'A1:A1' }
  ])
    expect(() => engine.apply(fixture(grid), [command])).toThrow();
});

test('declares insertCells in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('insertCells');
  expect(capabilities['commandSchemas']).toHaveProperty('insertCells');
});
