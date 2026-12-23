import { expect, test } from 'vitest';
import { attr, directChildren, parseXml } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/office/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const engine = new XlsxFormatEngine();
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const text = (source: Uint8Array, path: string) =>
  new TextDecoder().decode(new OoxmlPackage(source).part(path));
const bytes = (value: string) => new TextEncoder().encode(value);
const sheetPart = 'xl/worksheets/sheet1.xml';
const criteria =
  '<filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn><sortState ref="B6:C8"><sortCondition ref="C6:C8"/></sortState>';

function filteredWorkbook() {
  const source = engine.apply(engine.create('Filtered chart', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'B5:C8',
      values: [
        ['Status', 'Count'],
        ['Keep', 1],
        ['Other', 2],
        ['Keep', 3]
      ]
    },
    { type: 'insertChart', sheetId: 's1', range: 'B5:C8', chartType: 'column' },
    { type: 'insertChart', sheetId: 's1', range: 'B5:C8', chartType: 'line' },
    { type: 'setAutoFilter', sheetId: 's1', range: 'B5:C8', enabled: true },
    { type: 'setRowHidden', sheetId: 's1', row: '7', hidden: true }
  ]).document;
  return new OoxmlPackage(source).replace(
    sheetPart,
    bytes(
      text(source, sheetPart).replace(
        '<autoFilter ref="B5:C8"/>',
        `<autoFilter ref="B5:C8">${criteria}</autoFilter>`
      )
    )
  );
}

function preservedParts(source: Uint8Array, result: Uint8Array, changed: string[]) {
  const before = new OoxmlPackage(source),
    after = new OoxmlPackage(result);
  for (const path of before.names()) {
    if (!changed.includes(path)) expect(after.part(path), path).toEqual(before.part(path));
  }
}

const changedParts = [sheetPart, 'xl/worksheets/_rels/sheet1.xml.rels', '[Content_Types].xml'];

test('creates A1:A4 beside B5:C8 filtering without changing filters, charts, drawings or cell data', () => {
  const source = filteredWorkbook();
  const saved = engine.apply(source, [{ type: 'setTable', sheetId: 's1', range: 'A1:A4' }]);
  expect(saved.metadata).toMatchObject({
    sheets: [{ autoFilter: 'B5:C8', hiddenRows: [7], tables: [{ ref: 'A1:A4' }] }]
  });
  expect(text(saved.document, sheetPart)).toContain(
    `<autoFilter ref="B5:C8">${criteria}</autoFilter>`
  );
  const data = (content: Uint8Array) =>
    /<sheetData\b[\s\S]*?<\/sheetData>/.exec(text(content, sheetPart))?.[0];
  expect(data(saved.document)).toBe(data(source));
  preservedParts(source, saved.document, changedParts);
});

test('moves matching filter criteria and sort state into the table and removes only its local filter name', () => {
  const source = filteredWorkbook();
  const other = engine.apply(source, [
    { type: 'addSheet', name: 'Other' },
    { type: 'setAutoFilter', sheetId: 's2', range: 'D1:E4', enabled: true }
  ]).document;
  const saved = engine.apply(other, [{ type: 'setTable', sheetId: 's1', range: 'B5:C8' }]);
  expect(text(saved.document, 'xl/tables/table1.xml')).toContain(
    `<autoFilter ref="B5:C8">${criteria}</autoFilter>`
  );
  expect(text(saved.document, sheetPart)).not.toContain('<autoFilter');
  expect(saved.metadata).toMatchObject({
    sheets: expect.arrayContaining([
      expect.objectContaining({
        hiddenRows: [7],
        tables: [expect.objectContaining({ ref: 'B5:C8' })]
      })
    ])
  });
  const workbook = parseXml(new OoxmlPackage(saved.document).part('xl/workbook.xml'));
  const group = directChildren(workbook, SHEET, 'definedNames')[0]!;
  const filterNames = directChildren(group, SHEET, 'definedName').filter(
    (item) => attr(item, 'name') === '_xlnm._FilterDatabase'
  );
  expect(filterNames.map((item) => attr(item, 'localSheetId'))).toEqual(['1']);
  preservedParts(other, saved.document, [...changedParts, 'xl/workbook.xml']);
});

test('keeps namespace-qualified filter criteria valid when converting a matching range', () => {
  const original = filteredWorkbook();
  const source = new OoxmlPackage(original).replace(
    sheetPart,
    bytes(
      text(original, sheetPart)
        .replace('<worksheet ', `<worksheet xmlns:s="${SHEET}" `)
        .replace(
          /<(\/?)(autoFilter|filterColumn|filters|filter|sortState|sortCondition)(?=[\s/>])/g,
          '<$1s:$2'
        )
    )
  );
  const saved = engine.apply(source, [{ type: 'setTable', sheetId: 's1', range: 'B5:C8' }]);
  const table = parseXml(new OoxmlPackage(saved.document).part('xl/tables/table1.xml'));
  const filter = directChildren(table, SHEET, 'autoFilter')[0]!;
  expect(attr(filter, 'ref')).toBe('B5:C8');
  expect(directChildren(filter, SHEET, 'filterColumn')).toHaveLength(1);
  expect(directChildren(filter, SHEET, 'sortState')).toHaveLength(1);
});

test('refuses partial overlap instead of discarding existing filtering', () => {
  const source = filteredWorkbook();
  for (const range of ['B4:C7', 'A1:C8', 'B6:C8']) {
    expect(() => engine.apply(source, [{ type: 'setTable', sheetId: 's1', range }])).toThrow(
      /部分重叠/
    );
  }
});

test('creates A1:A4 and then B5:C8 on the same sheet, preserving the first table and all charts', () => {
  const source = filteredWorkbook();
  const first = engine.apply(source, [
    { type: 'setTable', sheetId: 's1', range: 'A1:A4' }
  ]).document;
  const saved = engine.apply(first, [{ type: 'setTable', sheetId: 's1', range: 'B5:C8' }]);
  expect(saved.metadata).toMatchObject({
    sheets: [{ tables: [{ ref: 'A1:A4' }, { ref: 'B5:C8' }] }]
  });
  expect(text(saved.document, 'xl/tables/table1.xml')).toBe(text(first, 'xl/tables/table1.xml'));
  expect(text(saved.document, 'xl/tables/table2.xml')).toContain(criteria);
  expect(text(saved.document, sheetPart)).not.toContain('<autoFilter');
  const root = parseXml(new OoxmlPackage(saved.document).part(sheetPart));
  const group = directChildren(root, SHEET, 'tableParts')[0]!;
  expect(attr(group, 'count')).toBe('2');
  expect(directChildren(group, SHEET, 'tablePart')).toHaveLength(2);
  preservedParts(first, saved.document, [...changedParts, 'xl/workbook.xml']);
  for (const range of ['A1:A4', 'A3:B6', 'B5:C8']) {
    expect(() =>
      engine.apply(saved.document, [{ type: 'setTable', sheetId: 's1', range }])
    ).toThrow(/已经有表格/);
  }
});

test('allocates a distinct relationship ID when appending to prefixed relationship XML', () => {
  const source = filteredWorkbook();
  const first = engine.apply(source, [
    { type: 'setTable', sheetId: 's1', range: 'A1:A4' }
  ]).document;
  const relPart = 'xl/worksheets/_rels/sheet1.xml.rels';
  const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const xml = text(first, relPart)
    .replace(
      '</Relationships>',
      `<Relationship Id="rIdTable2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
    )
    .replace(`xmlns="${packageRel}"`, `xmlns:p="${packageRel}"`)
    .replace(/<(\/?)(Relationships|Relationship)(?=[\s/>])/g, '<$1p:$2');
  const prepared = new OoxmlPackage(first).replace(relPart, bytes(xml));
  const saved = engine.apply(prepared, [{ type: 'setTable', sheetId: 's1', range: 'B5:C8' }]);
  const relations = directChildren(
    parseXml(new OoxmlPackage(saved.document).part(relPart)),
    packageRel,
    'Relationship'
  );
  const ids = relations.map((item) => attr(item, 'Id'));
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain('rIdTable2_1');
  const parts = directChildren(
    parseXml(new OoxmlPackage(saved.document).part(sheetPart)),
    SHEET,
    'tableParts'
  )[0]!;
  const links = directChildren(parts, SHEET, 'tablePart').map((item) =>
    attr(item, 'id', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships')
  );
  expect(links).toEqual(['rIdTable1', 'rIdTable2_1']);
});

test('keeps workbook table IDs unique even when an imported ID differs from its filename', () => {
  const source = filteredWorkbook();
  const first = engine.apply(source, [
    { type: 'setTable', sheetId: 's1', range: 'A1:A4' }
  ]).document;
  const imported = new OoxmlPackage(first).replace(
    'xl/tables/table1.xml',
    bytes(text(first, 'xl/tables/table1.xml').replace('id="1"', 'id="2"'))
  );
  const saved = engine.apply(imported, [{ type: 'setTable', sheetId: 's1', range: 'B5:C8' }]);
  const archive = new OoxmlPackage(saved.document);
  expect(attr(parseXml(archive.part('xl/tables/table1.xml')), 'id')).toBe('2');
  expect(attr(parseXml(archive.part('xl/tables/table3.xml')), 'id')).toBe('3');
  expect(archive.has('xl/tables/table2.xml')).toBe(false);
});

test('inspect hides data rows rejected by a worksheet autoFilter value list', () => {
  const source = engine.apply(engine.create('Filter read', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:B4',
      values: [
        ['Status', 'Count'],
        ['Keep', 1],
        ['Other', 2],
        ['Keep', 3]
      ]
    },
    { type: 'setAutoFilter', sheetId: 's1', range: 'A1:B4', enabled: true }
  ]).document;
  // Criteria only, with no <row hidden> marks — the shape some generators emit.
  const withCriteria = new OoxmlPackage(source).replace(
    sheetPart,
    bytes(
      text(source, sheetPart).replace(
        '<autoFilter ref="A1:B4"/>',
        '<autoFilter ref="A1:B4"><filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn></autoFilter>'
      )
    )
  );
  const metadata = engine.inspect(withCriteria).metadata as {
    sheets: Array<{ hiddenRows?: number[]; filterColumns?: unknown[]; autoFilter?: string }>;
  };
  const sheet = metadata.sheets[0]!;
  // Row 3 is "Other" → hidden; the header row 1 is never hidden.
  expect(sheet.hiddenRows).toEqual([3]);
  expect(sheet.autoFilter).toBe('A1:B4');
  expect(sheet.filterColumns).toEqual([{ colId: 0, values: ['Keep'] }]);
});

test('inspect keeps an explicit blank filter value matching empty cells', () => {
  const source = engine.apply(engine.create('Filter blank', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:A4',
      values: [['Name'], ['Alice'], [''], ['Bob']]
    },
    { type: 'setAutoFilter', sheetId: 's1', range: 'A1:A4', enabled: true }
  ]).document;
  const withCriteria = new OoxmlPackage(source).replace(
    sheetPart,
    bytes(
      text(source, sheetPart).replace(
        '<autoFilter ref="A1:A4"/>',
        '<autoFilter ref="A1:A4"><filterColumn colId="0"><filters><filter val=""/></filters></filterColumn></autoFilter>'
      )
    )
  );
  const metadata = engine.inspect(withCriteria).metadata as {
    sheets: Array<{ hiddenRows?: number[] }>;
  };
  // Only the empty row 3 is kept; rows 2 and 4 (Alice, Bob) are hidden.
  expect(metadata.sheets[0]!.hiddenRows).toEqual([2, 4]);
});

test.each([
  ['', [2, 4, 5, 6]],
  ['<filter val="Keep"/>', [4, 5, 6]]
])('honors the Excel blank flag with value filters %s', (values, hiddenRows) => {
  const source = engine.apply(engine.create('Filter blank flag', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:B6',
      values: [
        ['Status', 'Count'],
        ['Keep', 1],
        ['', 2],
        ['Other', 3],
        ['', 4],
        [' ', 5]
      ]
    },
    { type: 'setRowHidden', sheetId: 's1', row: '5', hidden: true },
    { type: 'setAutoFilter', sheetId: 's1', range: 'A1:B6', enabled: true }
  ]).document;
  const imported = new OoxmlPackage(source).replace(
    sheetPart,
    bytes(
      text(source, sheetPart).replace(
        '<autoFilter ref="A1:B6"/>',
        `<autoFilter ref="A1:B6"><filterColumn colId="0"><filters blank="1">${values}</filters></filterColumn></autoFilter>`
      )
    )
  );

  expect(engine.inspect(imported).metadata).toMatchObject({
    sheets: [{ hiddenRows }]
  });
});
