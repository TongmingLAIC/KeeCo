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
const sheetRels = (content: Uint8Array): string | undefined => {
  const pack = new OoxmlPackage(content);
  return pack.has('xl/worksheets/_rels/sheet1.xml.rels')
    ? new TextDecoder().decode(pack.part('xl/worksheets/_rels/sheet1.xml.rels'))
    : undefined;
};

interface CellView {
  cell: string;
  hyperlink?: string;
}

function cellView(document: Uint8Array, cell: string): CellView | undefined {
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{ cells: CellView[] }>;
  return sheets[0]!.cells.find((item) => item.cell === cell);
}

function fixture(extra = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row><row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>4</v></c></row></sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('adds an external link as a relationship and reads it back', () => {
  const saved = engine.apply(fixture(), [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: 'https://example.com/docs' }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('<hyperlinks><hyperlink ref="A1" r:id="rIdHyperlink1"/></hyperlinks>');
  const rels = sheetRels(saved.document);
  expect(rels).toContain(
    '<Relationship Id="rIdHyperlink1" Type="' +
      REL +
      '/hyperlink" Target="https://example.com/docs" TargetMode="External"/>'
  );
  expect(cellView(saved.document, 'A1')?.hyperlink).toBe('https://example.com/docs');
  expect(cellView(saved.document, 'B1')?.hyperlink).toBeUndefined();
});

test('writes an internal jump as a location with no relationship', () => {
  const saved = engine.apply(fixture(), [
    { type: 'setHyperlink', sheetId: 's1', cell: 'B2', url: '#Data!A1' }
  ]);
  expect(sheetXml(saved.document)).toContain('<hyperlink ref="B2" location="Data!A1"/>');
  expect(sheetRels(saved.document)).toBeUndefined();
  expect(cellView(saved.document, 'B2')?.hyperlink).toBe('#Data!A1');
});

test('re-links a cell without leaving an orphan relationship', () => {
  const first = engine.apply(fixture(), [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: 'https://example.com/one' }
  ]);
  const second = engine.apply(first.document, [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: 'https://example.com/two' }
  ]);
  const xml = sheetXml(second.document);
  expect(xml.match(/<hyperlink /g)?.length).toBe(1);
  const rels = sheetRels(second.document)!;
  expect(rels).toContain('Target="https://example.com/two"');
  expect(rels).not.toContain('https://example.com/one');
  expect(cellView(second.document, 'A1')?.hyperlink).toBe('https://example.com/two');
});

test('null removes the link and its relationship, keeping the cell value', () => {
  const linked = engine.apply(fixture(), [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: 'https://example.com/x' }
  ]);
  const cleared = engine.apply(linked.document, [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: null }
  ]);
  const xml = sheetXml(cleared.document);
  expect(xml).not.toContain('<hyperlinks');
  expect(sheetRels(cleared.document)).not.toContain('rIdHyperlink1');
  expect(cellView(cleared.document, 'A1')?.hyperlink).toBeUndefined();
  expect(xml).toContain('<c r="A1"><v>1</v></c>');
});

test('keeps other links when one cell is re-linked or cleared', () => {
  const two = engine.apply(fixture(), [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: 'https://example.com/a' },
    { type: 'setHyperlink', sheetId: 's1', cell: 'B1', url: 'https://example.com/b' }
  ]);
  const cleared = engine.apply(two.document, [
    { type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: null }
  ]);
  const xml = sheetXml(cleared.document);
  expect(xml).not.toContain('ref="A1"');
  expect(xml).toContain('ref="B1"');
  expect(cellView(cleared.document, 'B1')?.hyperlink).toBe('https://example.com/b');
});

test('rejects an invalid address and leaves the bytes untouched', () => {
  const source = fixture();
  const original = source.slice();
  for (const url of ['javascript:alert(1)', 'not a url', '#', 'ftp://example.com', 'https://a b']) {
    expect(() =>
      engine.apply(source, [{ type: 'setHyperlink', sheetId: 's1', cell: 'A1', url }])
    ).toThrow();
  }
  expect(source).toEqual(original);
});

test('declares setHyperlink in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities['commands']).toContain('setHyperlink');
  expect(capabilities['commandSchemas']).toHaveProperty('setHyperlink');
});
