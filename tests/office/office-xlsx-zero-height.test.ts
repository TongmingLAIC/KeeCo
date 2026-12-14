import { expect, test } from 'vitest';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { parseZip, readPartBytes, zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(extra = ''): Uint8Array {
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
      `<worksheet xmlns="${SHEET}">${extra}<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts><font><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellXfs><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

function flagOf(document: Uint8Array): boolean | undefined {
  const engine = new XlsxFormatEngine();
  const sheets = engine.inspect(document).metadata['sheets'] as Array<{
    zeroHeight?: boolean;
  }>;
  return sheets[0]!.zeroHeight;
}

function sheetXml(document: Uint8Array): string {
  const zip = parseZip(document);
  const part = zip.entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml')!;
  return new TextDecoder().decode(readPartBytes(part, createNodeHost()));
}

test('hides default-height rows, creating sheetFormatPr when absent', () => {
  const engine = new XlsxFormatEngine();
  const saved = engine.apply(fixture(), [
    { type: 'setSheetZeroHeight', sheetId: 's1', zeroHeight: true }
  ]);
  expect(flagOf(saved.document)).toBe(true);
  expect(sheetXml(saved.document)).toContain('zeroHeight="1"');
});

test('shows default-height rows again without dropping the default height', () => {
  const engine = new XlsxFormatEngine();
  const source = fixture(
    '<sheetFormatPr defaultRowHeight="16.8" zeroHeight="1"/><cols><col min="1" max="1" width="12"/></cols>'
  );
  const saved = engine.apply(source, [
    { type: 'setSheetZeroHeight', sheetId: 's1', zeroHeight: false }
  ]);
  const xml = sheetXml(saved.document);
  expect(xml).toContain('zeroHeight="0"');
  expect(xml).toContain('defaultRowHeight="16.8"');
  expect(flagOf(saved.document)).toBe(false);
});

test('collapses default-height rows to zero height under zeroHeight', () => {
  const engine = new XlsxFormatEngine();
  const rowHeightsOf = (document: Uint8Array): Record<number, number> => {
    const sheets = engine.inspect(document).metadata['sheets'] as Array<{
      rowHeights?: Record<number, number>;
    }>;
    return sheets[0]!.rowHeights ?? {};
  };
  // Row 1 has its own height; rows 2–3 fall back to the (zeroed) default.
  const source = fixture(
    '<sheetFormatPr defaultRowHeight="15" zeroHeight="1"/><cols><col min="1" max="1" width="12"/></cols>'
  );
  const heights = rowHeightsOf(source);
  expect(heights[1]).toBe(15);
  expect(heights[2]).toBe(0);
  expect(heights[3]).toBe(0);
  // Without zeroHeight the same rows keep the default height.
  const normal = fixture('<sheetFormatPr defaultRowHeight="15"/>');
  expect(rowHeightsOf(normal)[2]).toBe(15);
});

test('declares setSheetZeroHeight in capabilities', () => {
  const engine = new XlsxFormatEngine();
  expect(engine.capabilities()['commands']).toContain('setSheetZeroHeight');
});

test('rejects a non-boolean value', () => {
  const engine = new XlsxFormatEngine();
  expect(() =>
    engine.apply(fixture(), [
      { type: 'setSheetZeroHeight', sheetId: 's1', zeroHeight: 'yes' as never }
    ])
  ).toThrow();
});
