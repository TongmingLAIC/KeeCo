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
  columnWidths?: Record<string, number>;
  columnPageBreaks?: number[];
  autoFilter?: string;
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
  '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c></row>' +
  '<row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>6</v></c><c r="C2"><v>7</v></c><c r="D2"><v>8</v></c></row>' +
  '<row r="3"><c r="A3"><v>9</v></c><c r="B3"><v>10</v></c><c r="C3"><v>11</v></c><c r="D3"><v>12</v></c></row>';

test('deletes columns and pulls the columns to the right left, keeping rows', () => {
  const saved = engine.apply(fixture(threeRows), [
    { type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // Old B..D columns drop B,C; D moves to B. Row numbers stay.
  expect(xml).toContain('<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>4</v></c></row>');
  expect(xml).toContain('<row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>8</v></c></row>');
  expect(xml).not.toContain('<c r="C1"');
  expect(xml).toContain('<dimension ref="A1:B3"/>');
  expect(sheetView(saved.document).columnCount).toBe(2);
});

test('drops widths inside the band, shifts those right, splits those straddling', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '',
      '<cols><col min="1" max="1" width="12"/><col min="2" max="3" width="20"/><col min="4" max="6" width="30"/></cols>'
    ),
    [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 2 }]
  );
  const xml = sheetXml(saved.document);
  // Col 1 unchanged; 2:3 is wholly inside and removed; 4:6 moves to 2:4.
  expect(xml).toContain('<col min="1" max="1" width="12"/>');
  expect(xml).toContain('<col min="2" max="4" width="30"/>');
  expect(xml).not.toContain('width="20"');
});

test('splits a width range that straddles the deleted columns', () => {
  const saved = engine.apply(
    fixture(threeRows, '', '<cols><col min="1" max="3" width="20"/></cols>'),
    [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 1 }]
  );
  const xml = sheetXml(saved.document);
  // 1:3 straddles column 2: keep 1:1, shift 3 to 2.
  expect(xml).toContain('<col min="1" max="1" width="20"/>');
  expect(xml).toContain('<col min="2" max="2" width="20"/>');
});

test('drops a merge inside the band and shifts one to the right left', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '<mergeCells count="3"><mergeCell ref="A1:A1"/><mergeCell ref="C1:C2"/><mergeCell ref="D3:E3"/></mergeCells>'
    ),
    [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 2 }]
  );
  // A1:A1 sits left of the band and is unchanged; C1:C2 (column 3) is inside the
  // band and removed; D3:E3 (columns 4-5) moves left two to B3:C3.
  expect(sheetView(saved.document).mergedCells).toEqual(['A1:A1', 'B3:C3']);
});

test('refuses a merge only partly covered by the deleted columns', () => {
  const source = fixture(threeRows, '<mergeCells count="1"><mergeCell ref="B1:C1"/></mergeCells>');
  const original = source.slice();
  expect(() =>
    engine.apply(source, [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 1 }])
  ).toThrow(/合并单元格的一部分/);
  expect(source).toEqual(original);
});

test('drops page breaks inside the band and moves those right left', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '<colBreaks count="2" manualBreakCount="2"><brk id="2" max="1048576" man="1"/><brk id="4" max="1048576" man="1"/></colBreaks>'
    ),
    [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 2 }]
  );
  expect(sheetView(saved.document).columnPageBreaks).toEqual([2]);
});

test('contracts an auto filter and drops the filters of deleted columns', () => {
  const saved = engine.apply(
    fixture(
      threeRows,
      '<autoFilter ref="A1:D3"><filterColumn colId="1"><filters><filter val="x"/></filters></filterColumn><filterColumn colId="3"><filters><filter val="y"/></filters></filterColumn></autoFilter>'
    ),
    [{ type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 2 }]
  );
  const xml = sheetXml(saved.document);
  expect(sheetView(saved.document).autoFilter).toBe('A1:B3');
  // Column 2 (colId 1) is deleted → its filter drops; column 4 (colId 3) moves to B (colId 1).
  expect(xml).not.toContain('val="x"');
  expect(xml).toContain('<filterColumn colId="1"><filters><filter val="y"/>');
  expect(workbookXml(saved.document)).toContain(
    '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Data\'!$A$1:$B$3</definedName>'
  );
});

test('refuses a sheet with a formula and leaves the bytes untouched', () => {
  const withFormula = engine.apply(fixture(threeRows), [
    { type: 'setCellFormula', sheetId: 's1', cell: 'B2', formula: 'A1+A2' }
  ]);
  const original = withFormula.document.slice();
  expect(() =>
    engine.apply(withFormula.document, [
      { type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 1 }
    ])
  ).toThrow(/包含公式/);
  expect(withFormula.document).toEqual(original);
});

test('rejects an out-of-range atCol or count', () => {
  for (const command of [
    { type: 'deleteColumns', sheetId: 's1', atCol: 0, count: 1 },
    { type: 'deleteColumns', sheetId: 's1', atCol: 16_385, count: 1 },
    { type: 'deleteColumns', sheetId: 's1', atCol: 1, count: 0 }
  ])
    expect(() => engine.apply(fixture(threeRows), [command])).toThrow();
});

test('declares deleteColumns in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('deleteColumns');
  expect(capabilities['commandSchemas']).toHaveProperty('deleteColumns');
});
