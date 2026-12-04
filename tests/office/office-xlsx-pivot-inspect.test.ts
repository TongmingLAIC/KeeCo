import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

const engine = new XlsxFormatEngine();

/** A workbook whose sheet1 owns one pivot table, pivoting from a shared cache. */
function pivotFixture(reorderedPart?: 'worksheet' | 'pivot table'): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Source" sheetId="2" r:id="rId3"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${REL}/worksheet" Target="worksheets/source.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/worksheets/source.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/worksheets/_rels/sheet1.xml.rels': bytes(
      reorderedPart === 'worksheet'
        ? `<Relationships xmlns="${PACKAGE_REL}"><Relationship Target="../pivotTables/pivotTable1.xml" Id="rId1" Type="${REL}/pivotTable"/></Relationships>`
        : `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotTable" Target="../pivotTables/pivotTable1.xml"/></Relationships>`
    ),
    'xl/pivotTables/pivotTable1.xml': bytes(
      `<pivotTableDefinition xmlns="${SHEET}" name="PivotTable1"><location ref="A3:B6" firstHeaderRow="1"/>` +
        `<rowFields count="1"><field x="0"/></rowFields>` +
        `<colFields count="1"><field x="1"/></colFields>` +
        `<dataFields count="1"><dataField fld="2" name="求和项:金额"/></dataFields>` +
        `</pivotTableDefinition>`
    ),
    'xl/pivotTables/_rels/pivotTable1.xml.rels': bytes(
      reorderedPart === 'pivot table'
        ? `<Relationships xmlns="${PACKAGE_REL}"><Relationship Type="${REL}/pivotCacheDefinition" Id="rId1" Target="../pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
        : `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
    ),
    'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
      `<pivotCacheDefinition xmlns="${SHEET}" recordCount="2">` +
        `<cacheSource><worksheetSource sheet="Source" ref="A1:C20"/></cacheSource>` +
        `<cacheFields count="3">` +
        `<cacheField name="地区"/><cacheField name="季度"/><cacheField name="金额"/>` +
        `</cacheFields>` +
        `</pivotCacheDefinition>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('keeps a pivot-only sheet editable, exposing the pivot output range', () => {
  const result = engine.inspect(pivotFixture());
  const sheet = (result.metadata.sheets as Record<string, unknown>[])[0]!;
  // A pivot-only workbook no longer locks the whole sheet; only the output
  // range (pivotRanges) stays read-only.
  expect(sheet['editable']).toBe(true);
  expect(sheet['readOnlyCode']).toBeUndefined();
  expect(sheet['readOnlyReason']).toBeUndefined();
  expect(sheet['pivotRanges']).toEqual(['A3:B6']);
  expect(sheet['pivotReadOnly']).toBe(true);
  expect(sheet['pivots']).toEqual([
    {
      name: 'PivotTable1',
      ref: 'A3:B6',
      cacheId: 'xl/pivotCache/pivotCacheDefinition1.xml',
      summary: {
        source: 'Source!A1:C20',
        rows: [{ name: '地区', field: 0 }],
        columns: [{ name: '季度', field: 1 }],
        values: [{ name: '求和项:金额', field: 2 }]
      }
    }
  ]);
});

test('edits cells outside the pivot output but refuses edits inside it', () => {
  const source = pivotFixture();
  // A1 is outside the pivot's A3:B6 output: the write goes through.
  const written = engine.apply(source, [
    { type: 'setTableCell', sheetId: 's1', cell: 'A1', number: 42 }
  ]).document;
  const sheet = (engine.inspect(written).metadata.sheets as Record<string, unknown>[])[0]!;
  expect((sheet['cells'] as Array<{ cell: string; value: string }>)[0]).toMatchObject({
    cell: 'A1',
    value: '42'
  });
  // A4 is inside the pivot output: the write is refused.
  expect(() =>
    engine.apply(source, [{ type: 'setTableCell', sheetId: 's1', cell: 'A4', number: 1 }])
  ).toThrow(/数据透视表|pivot/i);
  // A range straddling the pivot is refused too.
  expect(() =>
    engine.apply(source, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A3:B4',
        values: [
          ['x', 'y'],
          ['z', 'w']
        ]
      }
    ])
  ).toThrow(/数据透视表|pivot/i);
});

test.each(['worksheet', 'pivot table'] as const)(
  'recognizes pivot output and cache with reordered %s relationship attributes',
  (reorderedPart) => {
    const source = pivotFixture(reorderedPart);
    const sheet = (engine.inspect(source).metadata.sheets as Record<string, unknown>[])[0]!;
    expect(sheet).toMatchObject({
      editable: true,
      pivotRanges: ['A3:B6'],
      pivots: [{ name: 'PivotTable1', summary: { source: 'Source!A1:C20' } }]
    });
    const saved = engine.apply(source, [
      { type: 'setTableCell', sheetId: 's1', cell: 'A1', number: 42 }
    ]).document;
    const reopened = (engine.inspect(saved).metadata.sheets as Record<string, unknown>[])[0]!;
    expect(reopened['cells']).toContainEqual(expect.objectContaining({ cell: 'A1', value: '42' }));
    expect(() =>
      engine.apply(source, [{ type: 'setTableCell', sheetId: 's1', cell: 'A4', number: 2 }])
    ).toThrow(/数据透视表|pivot/i);
  }
);

test('leaves an ordinary sheet editable with no pivot or reason', () => {
  const result = engine.inspect(
    zipFromParts({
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
        `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
      ),
      'xl/styles.xml': bytes(
        `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
      )
    })
  );
  const sheet = (result.metadata.sheets as Record<string, unknown>[])[0]!;
  expect(sheet['editable']).toBe(true);
  expect(sheet['pivots']).toBeUndefined();
  expect(sheet['readOnlyReason']).toBeUndefined();
});

test('omits the summary when the cache definition part is missing', () => {
  const result = engine.inspect(
    zipFromParts({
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
        `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotTable" Target="../pivotTables/pivotTable1.xml"/></Relationships>`
      ),
      'xl/pivotTables/pivotTable1.xml': bytes(
        `<pivotTableDefinition xmlns="${SHEET}" name="PivotTable1"><location ref="A3:B6"/></pivotTableDefinition>`
      ),
      'xl/pivotTables/_rels/pivotTable1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
      ),
      'xl/styles.xml': bytes(
        `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
      )
    })
  );
  const sheet = (result.metadata.sheets as Record<string, unknown>[])[0]!;
  const pivots = sheet['pivots'] as Array<Record<string, unknown>>;
  expect(pivots).toHaveLength(1);
  expect(pivots[0]!['summary']).toBeUndefined();
});

/** A realistic workbook: sheet1 is the source data (no pivot), sheet2 owns the
 *  pivot table whose cache reads sheet1. */
function sourceAndPivotFixture(): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="源数据" sheetId="1" r:id="rId1"/><sheet name="透视" sheetId="2" r:id="rId2"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/worksheets/sheet2.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="3"><c r="A3"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/worksheets/_rels/sheet2.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotTable" Target="../pivotTables/pivotTable1.xml"/></Relationships>`
    ),
    'xl/pivotTables/pivotTable1.xml': bytes(
      `<pivotTableDefinition xmlns="${SHEET}" name="PivotTable1"><location ref="A3:B6" firstHeaderRow="1"/><rowFields count="1"><field x="0"/></rowFields></pivotTableDefinition>`
    ),
    'xl/pivotTables/_rels/pivotTable1.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
    ),
    'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
      `<pivotCacheDefinition xmlns="${SHEET}" recordCount="2"><cacheSource><worksheetSource sheet="源数据" ref="A1:C20"/></cacheSource><cacheFields count="1"><cacheField name="地区"/></cacheFields></pivotCacheDefinition>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('locks the source sheet of a pivot workbook, matching the write guard', () => {
  const result = engine.inspect(sourceAndPivotFixture());
  const sheets = result.metadata.sheets as Record<string, unknown>[];
  const source = sheets.find((sheet) => sheet['name'] === '源数据')!;
  const pivot = sheets.find((sheet) => sheet['name'] === '透视')!;
  // The pivot sheet itself stays editable outside its output.
  expect(pivot['editable']).toBe(true);
  expect(pivot['pivotRanges']).toEqual(['A3:B6']);
  // The source sheet is not pivot-only: inspect reports it read-only so the
  // client never offers an edit the write guard would refuse.
  expect(source['editable']).toBe(false);
  expect(source['readOnlyCode']).toBe('structured_workbook');
  expect(source['readOnlyReason']).toBeTruthy();
  // The write guard agrees: editing the source sheet is refused.
  expect(() =>
    engine.apply(sourceAndPivotFixture(), [
      { type: 'setTableCell', sheetId: String(source['sheetId']), cell: 'A1', number: 5 }
    ])
  ).toThrow(/structured content|protected/i);
});

test('keeps a sheet read-only when its own cells feed the pivot cache', () => {
  const source = sourceAndPivotFixture();
  const archive = new OoxmlPackage(source);
  const cache = 'xl/pivotCache/pivotCacheDefinition1.xml';
  const changed = archive.replace(
    cache,
    bytes(new TextDecoder().decode(archive.part(cache)).replace('sheet="源数据"', 'sheet="透视"'))
  );
  const sheet = (engine.inspect(changed).metadata.sheets as Record<string, unknown>[]).find(
    (sheet) => sheet['name'] === '透视'
  )!;
  expect(sheet['editable']).toBe(false);
  expect(() =>
    engine.apply(changed, [{ type: 'setTableCell', sheetId: 's2', cell: 'A1', number: 42 }])
  ).toThrow();
});

test('keeps the sheet locked if any owned pivot has no usable output range', () => {
  const archive = new OoxmlPackage(sourceAndPivotFixture());
  const rel = 'xl/worksheets/_rels/sheet2.xml.rels';
  const changed = archive.replaceParts({
    [rel]: bytes(
      new TextDecoder()
        .decode(archive.part(rel))
        .replace(
          '</Relationships>',
          `<Relationship Id="rId2" Type="${REL}/pivotTable" Target="../pivotTables/pivotTable2.xml"/></Relationships>`
        )
    ),
    'xl/pivotTables/pivotTable2.xml': bytes(
      `<pivotTableDefinition xmlns="${SHEET}" name="Unknown"/>`
    )
  });
  const sheet = (engine.inspect(changed).metadata.sheets as Record<string, unknown>[]).find(
    (sheet) => sheet['name'] === '透视'
  )!;
  expect(sheet['editable']).toBe(false);
  expect(() =>
    engine.apply(changed, [{ type: 'setTableCell', sheetId: 's2', cell: 'A1', number: 42 }])
  ).toThrow();
});
