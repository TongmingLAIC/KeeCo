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
const calcMode = (content: Uint8Array): string | undefined =>
  engine.inspect(content).metadata['calcMode'] as string | undefined;

function fixture(calc = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets>${calc}</workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('inspect reports automatic mode when the workbook has no calcPr', () => {
  expect(calcMode(fixture())).toBe('auto');
});

test('sets manual mode on a workbook with no calcPr and inserts it in schema order', () => {
  const saved = engine.apply(fixture(), [{ type: 'setCalcMode', mode: 'manual' }]);
  const xml = workbookXml(saved.document);
  expect(xml).toContain('<calcPr calcMode="manual" fullCalcOnLoad="1" forceFullCalc="1"/>');
  // calcPr sits after sheets.
  expect(xml.indexOf('<sheets>')).toBeLessThan(xml.indexOf('<calcPr'));
  expect(calcMode(saved.document)).toBe('manual');
});

test('switches back to automatic mode and asks for a refresh', () => {
  const manual = engine.apply(fixture(), [{ type: 'setCalcMode', mode: 'manual' }]);
  const saved = engine.apply(manual.document, [{ type: 'setCalcMode', mode: 'auto' }]);
  expect(workbookXml(saved.document)).toContain(
    '<calcPr calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/>'
  );
  expect(calcMode(saved.document)).toBe('auto');
});

test('preserves other calcPr attributes such as calcId', () => {
  const seeded = fixture('<calcPr calcId="191029" calcMode="auto"/>');
  const saved = engine.apply(seeded, [{ type: 'setCalcMode', mode: 'manual' }]);
  const xml = workbookXml(saved.document);
  expect(xml).toContain('calcId="191029"');
  expect(xml).toContain('calcMode="manual"');
  expect(xml).toContain('fullCalcOnLoad="1"');
});

test('a missing calcPr on a manual workbook still reads as manual', () => {
  const seeded = fixture('<calcPr calcMode="manual"/>');
  expect(calcMode(seeded)).toBe('manual');
});

test('refuses a complex calcPr with child content', () => {
  const seeded = fixture('<calcPr calcMode="auto"><foo/></calcPr>');
  const original = seeded.slice();
  expect(() => engine.apply(seeded, [{ type: 'setCalcMode', mode: 'manual' }])).toThrow();
  expect(seeded).toEqual(original);
});

test('rejects an invalid mode or an unknown key', () => {
  for (const command of [
    { type: 'setCalcMode', mode: 'sometimes' },
    { type: 'setCalcMode', mode: 'auto', extra: 'x' },
    { type: 'setCalcMode' }
  ])
    expect(() => engine.apply(fixture(), [command])).toThrow();
});

test('refuses a protected workbook', () => {
  const protectedXml =
    `<workbook xmlns="${SHEET}" xmlns:r="${REL}">` +
    '<workbookProtection lockStructure="1"/>' +
    '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const document = zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(protectedXml),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><dimension ref="A1"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    )
  });
  const original = document.slice();
  expect(() => engine.apply(document, [{ type: 'setCalcMode', mode: 'manual' }])).toThrow(
    /保护|protected/
  );
  expect(document).toEqual(original);
});

test('declares the command in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('setCalcMode');
  expect(capabilities['commandSchemas']).toHaveProperty('setCalcMode');
});
