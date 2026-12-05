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

function fixture(extra = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('writes an inline list validation over the range', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setDataValidation',
      sheetId: 's1',
      range: 'B2:B5',
      kind: 'list',
      values: ['是', '否', '待定']
    }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<dataValidations count="1">');
  expect(xml).toContain('sqref="B2:B5"');
  expect(xml).toContain('<formula1>"是,否,待定"</formula1>');
});

test('keeps quotes and ampersands in inline list values', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setDataValidation',
      sheetId: 's1',
      range: 'B2:B5',
      kind: 'list',
      values: ['In "review"', 'Research & Development']
    }
  ]);
  expect(sheetXml(saved.document)).toContain(
    '<formula1>"In ""review"",Research &amp; Development"</formula1>'
  );
});

test('replaces an existing entry on the same range and keeps others', () => {
  const seeded = fixture(
    '<dataValidations count="2"><dataValidation type="list" sqref="B2:B5"><formula1>"旧1,旧2"</formula1></dataValidation><dataValidation type="list" sqref="C1:C3"><formula1>"X"</formula1></dataValidation></dataValidations>'
  );
  const saved = engine.apply(seeded, [
    { type: 'setDataValidation', sheetId: 's1', range: 'B2:B5', kind: 'list', values: ['新1'] }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<formula1>"新1"</formula1>');
  expect(xml).not.toContain('旧1');
  // The unrelated range is untouched.
  expect(xml).toContain('sqref="C1:C3"');
});

test('clears validations on the range with kind none', () => {
  const seeded = fixture(
    '<dataValidations count="1"><dataValidation type="list" sqref="B2:B5"><formula1>"A"</formula1></dataValidation></dataValidations>'
  );
  const saved = engine.apply(seeded, [
    { type: 'setDataValidation', sheetId: 's1', range: 'B2:B5', kind: 'none' }
  ]);
  expect(sheetXml(saved.document)).not.toContain('sqref="B2:B5"');
});

test('rejects a value containing a comma and an empty list', () => {
  const source = fixture();
  expect(() =>
    engine.apply(source, [
      { type: 'setDataValidation', sheetId: 's1', range: 'B2', kind: 'list', values: ['a,b'] }
    ])
  ).toThrow();
  expect(() =>
    engine.apply(source, [
      { type: 'setDataValidation', sheetId: 's1', range: 'B2', kind: 'list', values: [] }
    ])
  ).toThrow();
});

test('keeps the container count in step and drops it when the last entry goes', () => {
  const seeded = fixture(
    '<dataValidations count="1"><dataValidation type="list" sqref="C1:C3"><formula1>"X"</formula1></dataValidation></dataValidations>'
  );
  const added = engine.apply(seeded, [
    { type: 'setDataValidation', sheetId: 's1', range: 'B2:B5', kind: 'list', values: ['甲'] }
  ]);
  expect(sheetXml(added.document)).toContain('<dataValidations count="2">');

  const removed = engine.apply(added.document, [
    { type: 'setDataValidation', sheetId: 's1', range: 'C1:C3', kind: 'none' }
  ]);
  const xml = sheetXml(removed.document);
  expect(xml).toContain('<dataValidations count="1">');
  expect(xml).not.toContain('sqref="C1:C3"');

  const cleared = engine.apply(removed.document, [
    { type: 'setDataValidation', sheetId: 's1', range: 'B2:B5', kind: 'none' }
  ]);
  expect(sheetXml(cleared.document)).not.toContain('<dataValidations');
});

test('expands a self-closing container instead of leaving it empty', () => {
  const seeded = fixture('<dataValidations count="0"/>');
  const saved = engine.apply(seeded, [
    { type: 'setDataValidation', sheetId: 's1', range: 'B2', kind: 'list', values: ['甲', '乙'] }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<dataValidations count="1">');
  expect(xml).not.toContain('<dataValidations count="0"/>');
  expect(xml).toContain('<formula1>"甲,乙"</formula1>');
});
