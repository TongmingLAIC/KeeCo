import { expect, test } from 'vitest';
import { attr, directChildren, parseXml } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new XlsxFormatEngine();
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const sheetPart = 'xl/worksheets/sheet1.xml';
const text = (source: Uint8Array, path: string) =>
  new TextDecoder().decode(new OoxmlPackage(source).part(path));
const autoFilterOf = (source: Uint8Array) =>
  directChildren(parseXml(new OoxmlPackage(source).part(sheetPart)), SHEET, 'autoFilter')[0]!;

/** A header + three data rows (Status in A, Count in B) under an auto filter. */
function filteredWorkbook() {
  return engine.apply(engine.create('Filter column', 'briefing').document, [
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
}

test('writes a column value filter and hides the non-matching rows', () => {
  const saved = engine.apply(filteredWorkbook(), [
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['Keep'] }
  ]);
  expect(text(saved.document, sheetPart)).toContain(
    '<autoFilter ref="A1:B4"><filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn></autoFilter>'
  );
  expect(saved.metadata).toMatchObject({
    sheets: [
      { autoFilter: 'A1:B4', filterColumns: [{ colId: 0, values: ['Keep'] }], hiddenRows: [3] }
    ]
  });
});

test('replaces an existing filter on the same column in place', () => {
  const once = engine.apply(filteredWorkbook(), [
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['Keep'] }
  ]).document;
  const twice = engine.apply(once, [
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['Other'] }
  ]).document;
  const columns = directChildren(autoFilterOf(twice), SHEET, 'filterColumn');
  expect(columns).toHaveLength(1);
  expect(attr(columns[0]!, 'colId')).toBe('0');
  expect(text(twice, sheetPart)).toContain('<filter val="Other"/>');
  expect(text(twice, sheetPart)).not.toContain('<filter val="Keep"/>');
});

test('combines filters across columns and keeps them ordered by colId', () => {
  const source = engine.apply(filteredWorkbook(), [
    { type: 'setFilterColumn', sheetId: 's1', colId: 1, values: ['2', '3'] },
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['Keep'] }
  ]).document;
  expect(
    directChildren(autoFilterOf(source), SHEET, 'filterColumn').map((item) => attr(item, 'colId'))
  ).toEqual(['0', '1']);
  expect(engine.inspect(source).metadata).toMatchObject({
    sheets: [
      {
        filterColumns: [
          { colId: 0, values: ['Keep'] },
          { colId: 1, values: ['2', '3'] }
        ]
      }
    ]
  });
});

test('writes a blank entry as filters@blank and matches empty cells', () => {
  const source = engine.apply(engine.create('Blank', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:A4',
      values: [['Name'], ['Alice'], [''], ['Bob']]
    },
    { type: 'setAutoFilter', sheetId: 's1', range: 'A1:A4', enabled: true },
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: [''] }
  ]).document;
  expect(text(source, sheetPart)).toContain('<filters blank="1">');
  expect(engine.inspect(source).metadata).toMatchObject({
    sheets: [{ filterColumns: [{ colId: 0, values: [''] }], hiddenRows: [2, 4] }]
  });
});

test('clears one column filter with an empty value list, leaving the filter range', () => {
  const filtered = engine.apply(filteredWorkbook(), [
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['Keep'] }
  ]).document;
  const cleared = engine.apply(filtered, [
    { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: [] }
  ]).document;
  expect(text(cleared, sheetPart)).toContain('<autoFilter ref="A1:B4">');
  expect(text(cleared, sheetPart)).not.toContain('filterColumn');
  const clearedMeta = engine.inspect(cleared).metadata as {
    sheets: Array<{ filterColumns?: unknown[] }>;
  };
  expect(clearedMeta.sheets[0]!.filterColumns).toBeUndefined();
});

test('refuses a filter column on a sheet with no auto filter', () => {
  const plain = engine.create('No filter', 'briefing').document;
  expect(() =>
    engine.apply(plain, [{ type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['x'] }])
  ).toThrow(/auto filter/);
});

test('rejects an invalid column offset or oversized value list', () => {
  const source = filteredWorkbook();
  expect(() =>
    engine.apply(source, [{ type: 'setFilterColumn', sheetId: 's1', colId: -1, values: ['x'] }])
  ).toThrow(/filter column is invalid/);
  expect(() =>
    engine.apply(source, [
      { type: 'setFilterColumn', sheetId: 's1', colId: 0, values: ['x'.repeat(256)] }
    ])
  ).toThrow(/filter column is invalid/);
});

test('advertises setFilterColumn in capabilities and schemas', () => {
  const capabilities = engine.capabilities();
  expect(capabilities.commands).toContain('setFilterColumn');
  expect(capabilities['commandSchemas']).toHaveProperty('setFilterColumn', expect.any(Object));
});
