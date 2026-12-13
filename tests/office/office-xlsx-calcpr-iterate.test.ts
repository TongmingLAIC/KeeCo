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
const workbookXml = (content: Uint8Array): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part('xl/workbook.xml'));
const sheetXml = (content: Uint8Array, part: string): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part(part));

// Two-sheet workbook whose calcPr carries iterative calculation settings, the
// shape Excel writes when "Enable iterative calculation" is on.
function iterativeWorkbook(): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet9.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}">` +
        `<calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" iterate="1"><iterate iterateCount="100" iterateDelta="0.001"/></calcPr>` +
        `<sheets><sheet name="Data" sheetId="5" r:id="rId8"/><sheet name="Summary" sheetId="6" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId8" Type="${REL}/worksheet" Target="worksheets/sheet9.xml"/><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId9" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet9.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><f>Data!A1</f><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(`<styleSheet xmlns="${SHEET}"/>`)
  });
}

test('deleting a sheet keeps iterative calculation settings and marks the workbook dirty', () => {
  const result = engine.apply(iterativeWorkbook(), [{ type: 'deleteSheet', sheetId: 's5' }]);
  expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's6', name: 'Summary' }] });
  const archive = new OoxmlPackage(result.document);
  expect(archive.has('xl/worksheets/sheet9.xml')).toBe(false);
  const workbook = workbookXml(result.document);
  // The iterative configuration survives the forced full recalculation.
  expect(workbook).toContain('<iterate iterateCount="100" iterateDelta="0.001"/>');
  expect(workbook).toContain('iterate="1"');
  expect(workbook).toContain('calcId="191029"');
  expect(workbook).toContain('fullCalcOnLoad="1"');
  expect(workbook).toContain('forceFullCalc="1"');
  // The surviving formula follows the deleted sheet to #REF!.
  expect(sheetXml(result.document, 'xl/worksheets/sheet1.xml')).toContain('<f>#REF!</f>');
});

test('editing a formula on an iterative workbook preserves its calcPr children', () => {
  const result = engine.apply(iterativeWorkbook(), [
    { type: 'setCellFormula', sheetId: 's5', cell: 'B1', formula: 'A1*2' }
  ]);
  const workbook = workbookXml(result.document);
  expect(workbook).toContain('<iterate iterateCount="100" iterateDelta="0.001"/>');
  expect(workbook).toContain('iterate="1"');
  expect(workbook).toContain('fullCalcOnLoad="1"');
  expect(sheetXml(result.document, 'xl/worksheets/sheet9.xml')).toContain('<f>A1*2</f>');
});
