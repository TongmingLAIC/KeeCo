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
const definedNames = (content: Uint8Array): { name: string; refersTo: string }[] =>
  engine.inspect(content).metadata['definedNames'] as { name: string; refersTo: string }[];

function fixture(defined = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets>${defined}</workbook>`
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

test('adds a global name into a new definedNames group and reads it back', () => {
  const saved = engine.apply(fixture(), [
    { type: 'setDefinedName', name: '税率', refersTo: 'Data!$A$1:$B$2' }
  ]);
  const xml = workbookXml(saved.document);
  expect(xml).toContain('<definedNames>');
  expect(xml).toContain('<definedName name="税率">Data!$A$1:$B$2</definedName>');
  expect(definedNames(saved.document)).toEqual([{ name: '税率', refersTo: 'Data!$A$1:$B$2' }]);
});

test('a leading = on the target is dropped', () => {
  const saved = engine.apply(fixture(), [
    { type: 'setDefinedName', name: 'Total', refersTo: '=SUM(Data!$A$1:$A$2)' }
  ]);
  expect(workbookXml(saved.document)).toContain(
    '<definedName name="Total">SUM(Data!$A$1:$A$2)</definedName>'
  );
});

test('replacing an existing name keeps one element and updates its target', () => {
  const seeded = engine.apply(fixture(), [
    { type: 'setDefinedName', name: 'Rate', refersTo: 'Data!$A$1' }
  ]);
  const saved = engine.apply(seeded.document, [
    { type: 'setDefinedName', name: 'Rate', refersTo: 'Data!$B$2' }
  ]);
  const xml = workbookXml(saved.document);
  expect(xml.match(/<definedName name="Rate"/g)?.length).toBe(1);
  expect(xml).toContain('<definedName name="Rate">Data!$B$2</definedName>');
});

test('adds into an existing self-closing definedNames group', () => {
  const saved = engine.apply(fixture('<definedNames/>'), [
    { type: 'setDefinedName', name: 'N', refersTo: 'Data!$A$1' }
  ]);
  expect(workbookXml(saved.document)).toContain(
    '<definedNames><definedName name="N">Data!$A$1</definedName></definedNames>'
  );
});

test('deletes a name and drops the empty group', () => {
  const seeded = engine.apply(fixture(), [
    { type: 'setDefinedName', name: 'Only', refersTo: 'Data!$A$1' }
  ]);
  const saved = engine.apply(seeded.document, [{ type: 'deleteDefinedName', name: 'Only' }]);
  const xml = workbookXml(saved.document);
  expect(xml).not.toContain('definedNames');
  expect(xml).not.toContain('<definedName');
  expect(definedNames(saved.document)).toEqual([]);
});

test('deleting one of two names keeps the group and the other name', () => {
  const seeded = engine.apply(fixture(), [
    { type: 'setDefinedName', name: 'A', refersTo: 'Data!$A$1' },
    { type: 'setDefinedName', name: 'B', refersTo: 'Data!$B$1' }
  ]);
  const saved = engine.apply(seeded.document, [{ type: 'deleteDefinedName', name: 'A' }]);
  expect(definedNames(saved.document)).toEqual([{ name: 'B', refersTo: 'Data!$B$1' }]);
});

test('deleting a missing name is a no-op', () => {
  const document = fixture();
  const saved = engine.apply(document, [{ type: 'deleteDefinedName', name: 'Nope' }]);
  expect(saved.document).toEqual(document);
});

test('the view exposes user names and hides only the filter database', () => {
  // The inspect metadata stays a full read model: print area/titles remain
  // visible to other consumers (template manifest, print commands). The name
  // manager filters `_xlnm.*` in the client, not here.
  const defined =
    '<definedNames>' +
    '<definedName name="Mine">Data!$A$1</definedName>' +
    '<definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1:$B$2</definedName>' +
    '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$2</definedName>' +
    '</definedNames>';
  const names = definedNames(fixture(defined)).map((item) => item.name);
  expect(names).toContain('Mine');
  expect(names).toContain('_xlnm.Print_Area');
  expect(names).not.toContain('_xlnm._FilterDatabase');
});

test('rejects an invalid name, an empty target and an unknown key', () => {
  for (const command of [
    { type: 'setDefinedName', name: '1bad', refersTo: 'Data!$A$1' },
    { type: 'setDefinedName', name: 'A1', refersTo: 'Data!$A$1' },
    { type: 'setDefinedName', name: 'R1C1', refersTo: 'Data!$A$1' },
    { type: 'setDefinedName', name: 'ok', refersTo: '' },
    { type: 'setDefinedName', name: 'ok', refersTo: 'Data!$A$1', extra: 'x' },
    { type: 'deleteDefinedName', name: 'bad name' }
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
  expect(() =>
    engine.apply(document, [{ type: 'setDefinedName', name: 'X', refersTo: 'Data!$A$1' }])
  ).toThrow(/保护|protected/);
  expect(document).toEqual(original);
});

test('declares the commands in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('setDefinedName');
  expect(capabilities['commands']).toContain('deleteDefinedName');
  expect(capabilities['commandSchemas']).toHaveProperty('setDefinedName');
  expect(capabilities['commandSchemas']).toHaveProperty('deleteDefinedName');
});
