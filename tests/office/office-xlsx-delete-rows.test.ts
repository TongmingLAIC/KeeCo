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
  rowHeights?: Record<number, number>;
  rowPageBreaks?: number[];
  autoFilter?: string;
  mergedCells?: string[];
}

function sheetView(document: Uint8Array): SheetView {
  const sheets = engine.inspect(document).metadata['sheets'] as SheetView[];
  return sheets[0]!;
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
  '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row>' +
  '<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>4</v></c></row>' +
  '<row r="3"><c r="A3"><v>5</v></c><c r="B3"><v>6</v></c></row>' +
  '<row r="4"><c r="A4"><v>7</v></c><c r="B4"><v>8</v></c></row>' +
  '<row r="5" ht="30" customHeight="1"><c r="A5"><v>9</v></c><c r="B5"><v>10</v></c></row>';

test('deletes rows and pulls the rows below up, keeping their heights', () => {
  const saved = engine.apply(fixture(fiveRows), [
    { type: 'deleteRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // Old row 5 (the tall one) becomes row 3 with its height intact.
  expect(xml).toContain(
    '<row r="3" ht="30" customHeight="1"><c r="A3"><v>9</v></c><c r="B3"><v>10</v></c></row>'
  );
  expect(xml).toContain('<row r="1"><c r="A1"><v>1</v></c>');
  expect(xml).not.toContain('<row r="4"');
  expect(xml).not.toContain('<row r="5"');
  expect(xml).toContain('<dimension ref="A1:B3"/>');
  expect(sheetView(saved.document).rowCount).toBe(3);
});

test('drops a merge fully inside the deleted rows and shifts one below', () => {
  const saved = engine.apply(
    fixture(
      fiveRows,
      '<mergeCells count="3"><mergeCell ref="A1:B1"/><mergeCell ref="A3:B3"/><mergeCell ref="A5:B5"/></mergeCells>'
    ),
    [{ type: 'deleteRows', sheetId: 's1', atRow: 3, count: 2 }]
  );
  // A3:B3 is inside the band and removed; A5:B5 moves to A3:B3; A1:B1 stays.
  expect(sheetView(saved.document).mergedCells).toEqual(['A1:B1', 'A3:B3']);
  expect(sheetXml(saved.document)).toContain('<mergeCells count="2">');
});

test('refuses a merge only partly covered by the deleted rows', () => {
  const source = fixture(fiveRows, '<mergeCells count="1"><mergeCell ref="A2:B3"/></mergeCells>');
  const original = source.slice();
  expect(() =>
    engine.apply(source, [{ type: 'deleteRows', sheetId: 's1', atRow: 3, count: 1 }])
  ).toThrow(/合并单元格的一部分/);
  expect(source).toEqual(original);
});

test('drops page breaks inside the band and moves those below it up', () => {
  const saved = engine.apply(
    fixture(
      fiveRows,
      '<rowBreaks count="2" manualBreakCount="2"><brk id="3" max="16383" man="1"/><brk id="5" max="16383" man="1"/></rowBreaks>'
    ),
    [{ type: 'deleteRows', sheetId: 's1', atRow: 3, count: 2 }]
  );
  // Break at 3 is deleted; break at 5 moves to 3.
  expect(sheetView(saved.document).rowPageBreaks).toEqual([3]);
});

test('contracts an auto filter and keeps its name in step', () => {
  const saved = engine.apply(fixture(fiveRows, '<autoFilter ref="A1:B5"/>'), [
    { type: 'deleteRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  expect(sheetView(saved.document).autoFilter).toBe('A1:B3');
  expect(workbookXml(saved.document)).toContain(
    '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Data\'!$A$1:$B$3</definedName>'
  );
});

test('drops a conditional format wholly inside and contracts one straddling', () => {
  const extra =
    '<conditionalFormatting sqref="A4:B4"><cfRule type="cellIs" priority="1" operator="greaterThan"><formula>1</formula></cfRule></conditionalFormatting>' +
    '<conditionalFormatting sqref="A1:B5"><cfRule type="cellIs" priority="2" operator="greaterThan"><formula>1</formula></cfRule></conditionalFormatting>';
  const saved = engine.apply(fixture(fiveRows, extra), [
    { type: 'deleteRows', sheetId: 's1', atRow: 3, count: 2 }
  ]);
  const xml = sheetXml(saved.document);
  // A4:B4 sits inside the deleted band and is removed; A1:B5 contracts to A1:B3.
  expect(xml).not.toContain('sqref="A4:B4"');
  expect(xml).toContain('<conditionalFormatting sqref="A1:B3">');
});

test('refuses a sheet with a formula and leaves the bytes untouched', () => {
  const withFormula = engine.apply(fixture(fiveRows), [
    { type: 'setCellFormula', sheetId: 's1', cell: 'B2', formula: 'A1+A2' }
  ]);
  const original = withFormula.document.slice();
  expect(() =>
    engine.apply(withFormula.document, [{ type: 'deleteRows', sheetId: 's1', atRow: 3, count: 1 }])
  ).toThrow(/包含公式/);
  expect(withFormula.document).toEqual(original);
});

test('refuses a workbook with a print area', () => {
  const withArea = engine.apply(fixture(fiveRows), [
    { type: 'setPrintArea', sheetId: 's1', range: 'A1:B5' }
  ]);
  const original = withArea.document.slice();
  expect(() =>
    engine.apply(withArea.document, [{ type: 'deleteRows', sheetId: 's1', atRow: 3, count: 1 }])
  ).toThrow(/命名区域或打印区域/);
  expect(withArea.document).toEqual(original);
});

test('rejects an out-of-range atRow or count', () => {
  for (const command of [
    { type: 'deleteRows', sheetId: 's1', atRow: 0, count: 1 },
    { type: 'deleteRows', sheetId: 's1', atRow: 1_048_577, count: 1 },
    { type: 'deleteRows', sheetId: 's1', atRow: 1, count: 0 }
  ])
    expect(() => engine.apply(fixture(fiveRows), [command])).toThrow();
});

test('declares deleteRows in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('deleteRows');
  expect(capabilities['commandSchemas']).toHaveProperty('deleteRows');
});
