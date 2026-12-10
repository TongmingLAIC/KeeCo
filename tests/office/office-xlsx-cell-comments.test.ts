import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(pageSetup = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${pageSetup}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function commentsOf(document: Uint8Array): string | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    printCellComments?: string;
  }>;
  return sheets[0]!.printCellComments;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('sets cell-comment printing, creating pageSetup when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setPageCellComments', sheetId: 's1', cellComments: 'atEnd' }
  ]);
  expect(commentsOf(saved.document)).toBe('atEnd');
  expect(sheetXml(saved.document)).toContain('cellComments="atEnd"');
});

test('changes the mode without dropping orientation', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture('<pageSetup orientation="landscape" cellComments="none"/>');
  const saved = engine.apply(source, [
    { type: 'setPageCellComments', sheetId: 's1', cellComments: 'asDisplayed' }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('cellComments="asDisplayed"');
  expect(xml).toContain('orientation="landscape"');
  expect(commentsOf(saved.document)).toBe('asDisplayed');
});

test('declares setPageCellComments in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setPageCellComments');
});

test('rejects an unknown mode', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setPageCellComments', sheetId: 's1', cellComments: 'bogus' as never }
    ])
  ).toThrow();
});
