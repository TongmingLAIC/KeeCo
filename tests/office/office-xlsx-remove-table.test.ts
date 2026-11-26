import { expect, test } from 'vitest';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';
const engine = new XlsxFormatEngine();
test('converts one table to ordinary cells while preserving values, direct styles, other tables and charts', () => {
  const source = engine.apply(engine.create('Tables', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:B3',
      values: [
        ['Name', 'Value'],
        ['A', 1],
        ['B', 2]
      ]
    },
    { type: 'setCellStyle', sheetId: 's1', cell: 'B2', fillColor: '#FF00FF' },
    { type: 'insertChart', sheetId: 's1', range: 'A1:B3' },
    { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: 'First' },
    { type: 'setTable', sheetId: 's1', range: 'D1:E3', name: 'Second' }
  ]).document;
  const before = new OoxmlPackage(source);
  const result = engine.apply(source, [{ type: 'removeTable', sheetId: 's1', tableName: 'First' }]);
  expect(result.metadata).toMatchObject({ sheets: [{ tables: [{ name: 'Second' }] }] });
  const after = new OoxmlPackage(result.document);
  expect(after.has('xl/tables/table1.xml')).toBe(false);
  for (const part of before
    .names()
    .filter(
      (name) =>
        ![
          'xl/tables/table1.xml',
          'xl/worksheets/sheet1.xml',
          'xl/worksheets/_rels/sheet1.xml.rels',
          '[Content_Types].xml'
        ].includes(name)
    ))
    expect(after.part(part), part).toEqual(before.part(part));
  const data = (archive: OoxmlPackage) =>
    /<sheetData\b[\s\S]*?<\/sheetData>/.exec(
      new TextDecoder().decode(archive.part('xl/worksheets/sheet1.xml'))
    )?.[0];
  expect(data(after)).toBe(data(before));
  const plain = engine.apply(result.document, [
    { type: 'removeTable', sheetId: 's1', tableName: 'Second' }
  ]);
  expect((plain.metadata.sheets as { tables?: unknown }[])[0]?.tables).toBeUndefined();
  expect(
    new TextDecoder().decode(new OoxmlPackage(plain.document).part('xl/worksheets/sheet1.xml'))
  ).not.toContain('tableParts');
  expect(() =>
    engine.apply(source, [{ type: 'removeTable', sheetId: 's2', tableName: 'First' }])
  ).toThrow();
  expect(() =>
    engine.apply(source, [{ type: 'removeTable', sheetId: 's1', tableName: 'Missing' }])
  ).toThrow();
});

test('rejects removal when formulas still depend on the table structure', () => {
  const tabled = engine.apply(engine.create('References', 'briefing').document, [
    { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: 'Sales' }
  ]).document;
  const archive = new OoxmlPackage(tabled);
  const path = 'xl/worksheets/sheet1.xml';
  const xml = new TextDecoder().decode(archive.part(path));
  for (const formula of ['SUM(Sales[Value])', 'SUM([Value])']) {
    const source = archive.replace(
      path,
      new TextEncoder().encode(
        xml.replace(
          '</sheetData>',
          `<row r="20"><c r="A20"><f>${formula}</f><v>0</v></c></row></sheetData>`
        )
      )
    );
    expect(() =>
      engine.apply(source, [{ type: 'removeTable', sheetId: 's1', tableName: 'Sales' }])
    ).toThrow(/结构化公式/);
  }
  for (const command of [
    { type: 'removeTable', sheetId: 's1', tableName: 'Sales', styleName: 'extra' },
    { type: 'removeTable', sheetId: 'bad', tableName: 'Sales' }
  ])
    expect(() => engine.apply(tabled, [command])).toThrow();
});
