import { expect, it } from 'vitest';
import {
  sheetFormatPatch,
  sheetSplitValues,
  sheetFindCell,
  sheetFindMatches,
  sheetAutoColumnWidths,
  sheetSortValues,
  sheetNumberFormatOptions,
  sheetReplaceValues
} from './officeSheetEditing';

function cells(values: Record<string, string>) {
  return new Map(
    Object.entries(values).map(([cell, value]) => [cell, { cell, value, rawValue: value }])
  );
}

it('sorts a selection by its first column and keeps the header row in place', () => {
  const sorted = sheetSortValues(
    cells({
      A1: '名称',
      B1: '数量',
      A2: '苹果',
      B2: '3',
      A3: '香蕉',
      B3: '1',
      A4: '橙子',
      B4: '2'
    }),
    's1',
    'A1:B4',
    false,
    true
  );
  expect(sorted?.command).toMatchObject({
    type: 'setRangeValues',
    sheetId: 's1',
    range: 'A2:B4',
    parseFormulas: true
  });
  expect(sorted?.command).toMatchObject({
    values: [
      ['橙子', 2],
      ['苹果', 3],
      ['香蕉', 1]
    ]
  });
});

it('sorts numbers numerically and text alphabetically, numbers first', () => {
  const sorted = sheetSortValues(
    cells({ A1: '10', A2: '2', A3: '苹果', A4: '香蕉' }),
    's1',
    'A1:A4',
    false,
    false
  );
  expect(sorted?.command).toMatchObject({
    values: [[2], [10], ['苹果'], ['香蕉']]
  });
});

it('reverses the order when descending', () => {
  const sorted = sheetSortValues(cells({ A1: '1', A2: '3', A3: '2' }), 's1', 'A1:A3', true, false);
  expect(sorted?.command).toMatchObject({ values: [[3], [2], [1]] });
});

it('does nothing for a single row or a header with no data rows', () => {
  expect(sheetSortValues(cells({ A1: '1' }), 's1', 'A1:A1', false, false)).toBeUndefined();
  expect(sheetSortValues(cells({ A1: 'h', A2: 'x' }), 's1', 'A1:A2', false, true)).toBeUndefined();
});

it('sorts by a later column when a custom sort key is chosen', () => {
  const sorted = sheetSortValues(
    cells({
      A1: '名称',
      B1: '数量',
      A2: '苹果',
      B2: '3',
      A3: '香蕉',
      B3: '1',
      A4: '橙子',
      B4: '2'
    }),
    's1',
    'A1:B4',
    false,
    true,
    1
  );
  expect(sorted?.command).toMatchObject({
    range: 'A2:B4',
    values: [
      ['香蕉', 1],
      ['橙子', 2],
      ['苹果', 3]
    ]
  });
  expect(
    sheetSortValues(cells({ A1: 'h', A2: 'x' }), 's1', 'A1:A2', false, true, 3)
  ).toBeUndefined();
});

it('does nothing when the selected range is not fully loaded', () => {
  expect(sheetSortValues(cells({ A1: 'h', A2: '2' }), 's1', 'A1:A3', false, true)).toBeUndefined();
});

it('fits each selected column to its widest loaded value', () => {
  const widths = sheetAutoColumnWidths(
    cells({ A1: '名称', B1: '数量', A2: '苹果', B2: '3', A3: '香蕉', B3: '1200' }),
    { left: 1, right: 2, top: 1, bottom: 3 }
  );
  expect(widths).toEqual([
    { column: 'A', width: 6 },
    { column: 'B', width: 6 }
  ]);
});

it('skips empty columns and clamps the estimate to the sheet limits', () => {
  const widths = sheetAutoColumnWidths(cells({ A1: '', B1: 'x'.repeat(400), C1: '长' }), {
    left: 1,
    right: 3,
    top: 1,
    bottom: 1
  });
  expect(widths).toEqual([
    { column: 'B', width: 255 },
    { column: 'C', width: 4 }
  ]);
});

it('copies the visible cell format into an engine patch and drops defaults', () => {
  expect(
    sheetFormatPatch({
      bold: true,
      italic: false,
      underline: false,
      fontSizePt: 14,
      fontName: '',
      textColor: '#ff0000',
      fillColor: 'transparent',
      align: 'center',
      vertical: 'bottom',
      border: '',
      wrapText: false
    })
  ).toEqual({
    bold: true,
    italic: false,
    underline: false,
    fontSizePt: 14,
    textColor: '#ff0000',
    align: 'center',
    vertical: 'bottom',
    wrapText: false
  });
});

it('translates a built-in number-format id back into its format code', () => {
  expect(sheetFormatPatch({ numberFormatId: 4 })).toEqual({ numberFormat: '#,##0.00' });
  expect(sheetFormatPatch({ numberFormatId: 10 })).toEqual({ numberFormat: '0.00%' });
  expect(sheetFormatPatch({ numberFormat: 'yyyy-mm-dd' })).toEqual({
    numberFormat: 'yyyy-mm-dd'
  });
  expect(sheetFormatPatch({ numberFormatId: 0 })).toEqual({});
});

it('finds the next matching cell in row-major order and wraps to the top', () => {
  const sheet = cells({ A1: '苹果', B1: '香蕉', A2: '苹果汁', B2: '橙子' });
  expect(sheetFindCell(sheet, '苹果')).toBe('A1');
  expect(sheetFindCell(sheet, '苹果', 'A1')).toBe('A2');
  expect(sheetFindCell(sheet, '苹果', 'A2')).toBe('A1');
  expect(sheetFindCell(sheet, '橙')).toBe('B2');
  expect(sheetFindCell(sheet, '香蕉', 'B1')).toBe('B1');
  expect(sheetFindCell(sheet, '不存在')).toBeUndefined();
  expect(sheetFindCell(sheet, '   ')).toBeUndefined();
});

it('skips both formula source text and computed values when finding and counting', () => {
  const sheet = new Map([
    ['A1', { value: '6', formula: '3*2' }],
    ['A2', { value: '10', formula: 'SUM(A1:A1)' }],
    ['A3', { value: 'sum sum' }],
    ['B3', { value: 'SUM' }]
  ]);
  expect(sheetFindCell(sheet, '=3*2')).toBeUndefined();
  expect(sheetFindCell(sheet, '10')).toBeUndefined();
  expect(sheetFindCell(sheet, 'sum')).toBe('A3');
  expect(sheetFindCell(sheet, 'sum', 'B3')).toBe('A3');
  expect(sheetFindMatches(sheet, ' SUM ')).toEqual(['A3', 'B3']);
  expect(sheetFindMatches(sheet, '   ')).toEqual([]);
});

it('splits the leftmost column on the chosen delimiter and keeps empty fields', () => {
  const split = sheetSplitValues(
    cells({ A1: '张,三', A2: '李,四,五' }),
    's1',
    'A1:A2',
    'comma',
    'A1:C2'
  );
  expect(split?.range).toBe('A1:C2');
  expect(split?.command).toMatchObject({
    type: 'setRangeValues',
    sheetId: 's1',
    range: 'A1:C2',
    values: [
      ['张', '三', ''],
      ['李', '四', '五']
    ]
  });
  expect(split?.values['cell:s1:C1']).toBe('');
});

it('supports tab, semicolon and space delimiters', () => {
  expect(
    sheetSplitValues(cells({ A1: 'a\tb' }), 's1', 'A1:A1', 'tab', 'A1:C1')?.command
  ).toMatchObject({
    values: [['a', 'b']]
  });
  expect(
    sheetSplitValues(cells({ A1: 'a;b' }), 's1', 'A1:A1', 'semicolon', 'A1:C1')?.command
  ).toMatchObject({ values: [['a', 'b']] });
  expect(
    sheetSplitValues(cells({ A1: 'a b' }), 's1', 'A1:A1', 'space', 'A1:C1')?.command
  ).toMatchObject({
    values: [['a', 'b']]
  });
});

it('converts plain numbers but preserves identifiers and leading zeros', () => {
  const split = sheetSplitValues(cells({ A1: '007,42,3.5' }), 's1', 'A1:A1', 'comma', 'A1:C1');
  expect(split?.command).toMatchObject({ values: [['007', 42, 3.5]] });
});

it('does nothing when no cell contains the delimiter', () => {
  expect(sheetSplitValues(cells({ A1: 'plain' }), 's1', 'A1:A1', 'comma')).toBeUndefined();
  expect(sheetSplitValues(cells({}), 's1', 'A1:A3', 'comma')).toBeUndefined();
});

it('never splits a formula cell, which holds a computed value', () => {
  const formulaCells = new Map([['A1', { cell: 'A1', formula: 'A2&","&B2', value: 'x,y' }]]);
  expect(sheetSplitValues(formulaCells, 's1', 'A1:A1', 'comma')).toBeUndefined();
});

it('uses displayed formula results and formatted values for automatic widths', () => {
  expect(
    sheetAutoColumnWidths(
      new Map([
        ['A1', { formula: 'B1', value: '123456789012345', displayValue: '123,456,789,012,345' }]
      ]),
      { left: 1, right: 1, top: 1, bottom: 1 }
    )
  ).toEqual([{ column: 'A', width: 21 }]);
});

it('refuses mixed formulas, truncated sources and unknown source or destination cells when splitting', () => {
  const known = 'A1:C2';
  expect(
    sheetSplitValues(
      new Map([
        ['A1', { value: 'x,y' }],
        ['A2', { value: 'x,y', formula: 'B1' }]
      ]),
      's1',
      'A1:A2',
      'comma',
      known
    )
  ).toBeUndefined();
  expect(
    sheetSplitValues(
      new Map([['A1', { value: 'x,y', truncated: true }]]),
      's1',
      'A1',
      'comma',
      known
    )
  ).toBeUndefined();
  expect(sheetSplitValues(cells({ A1: 'x,y' }), 's1', 'A1:A3', 'comma', known)).toBeUndefined();
  expect(sheetSplitValues(cells({ A1: 'x,y' }), 's1', 'A1', 'comma', 'A1:A2')).toBeUndefined();
});

it('refuses to overwrite right-hand values, formulas, or shorter-row padding', () => {
  for (const existing of [{ value: 'keep' }, { value: '', formula: '""' }]) {
    expect(
      sheetSplitValues(
        new Map([
          ['A1', { value: 'x,y' }],
          ['B1', existing]
        ]),
        's1',
        'A1',
        'comma',
        'A1:C2'
      )
    ).toBeUndefined();
  }
  expect(
    sheetSplitValues(cells({ A1: 'x,y', A2: 'z', B2: 'keep' }), 's1', 'A1:A2', 'comma', 'A1:C2')
  ).toBeUndefined();
});

it('offers the built-in number formats and keeps the usual ones first', () => {
  const options = sheetNumberFormatOptions('');
  expect(options.slice(0, 4)).toEqual([
    { value: '', label: '常规' },
    { value: '0', label: '整数' },
    { value: '0.00', label: '两位小数' },
    { value: '0%', label: '百分比' }
  ]);
  expect(options.map((option) => option.value)).toEqual(
    expect.arrayContaining(['¥#,##0.00', '0.00E+00', 'yyyy-mm-dd hh:mm', 'hh:mm:ss', '@'])
  );
  // The current value is always among the options so the select is never blank.
  expect(options.find((option) => option.value === '')).toBeTruthy();
});

it('appends an unlisted format the sheet already uses', () => {
  const options = sheetNumberFormatOptions('#,##0 "件"');
  expect(options.at(-1)).toEqual({ value: '#,##0 "件"', label: '#,##0 "件"' });
  // A listed format is not duplicated.
  expect(sheetNumberFormatOptions('0.00').filter((option) => option.value === '0.00')).toHaveLength(
    1
  );
});

it('writes only matching cells, preserving intervening values and formulas', () => {
  const source: Parameters<typeof sheetReplaceValues>[0] = cells({
    A1: '苹果 派',
    A2: '保留',
    B2: '香蕉',
    A4: '苹果汁'
  });
  source.set('A3', { value: '苹果', formula: '"苹果"' });
  const replaced = sheetReplaceValues(source, 's1', '苹果', '橘子');
  expect(replaced?.replaced).toBe(2);
  expect(replaced?.commands).toEqual([
    { type: 'setRangeValues', sheetId: 's1', range: 'A1', values: [['橘子 派']] },
    { type: 'setRangeValues', sheetId: 's1', range: 'A4', values: [['橘子汁']] }
  ]);
});

it('matches case-insensitively, keeps the surrounding text and treats the needle literally', () => {
  const replaced = sheetReplaceValues(cells({ A1: 'Hello World' }), 's1', 'world', 'there');
  expect(replaced?.values).toEqual({ 'cell:s1:A1': 'Hello there' });
  // A dot is literal, not a regex wildcard.
  expect(sheetReplaceValues(cells({ A1: 'a.b' }), 's1', 'a.b', 'x')?.values).toEqual({
    'cell:s1:A1': 'x'
  });
  expect(sheetReplaceValues(cells({ A1: 'axb' }), 's1', 'a.b', 'x')).toBeUndefined();
});

it('skips formula cells and reports nothing when no cell matches', () => {
  const withFormula = new Map([
    ['A1', { cell: 'A1', formula: '"apple"', value: 'apple' }],
    ['A2', { cell: 'A2', value: 'apple pie', rawValue: 'apple pie' }]
  ]);
  const replaced = sheetReplaceValues(withFormula, 's1', 'apple', 'pear');
  expect(replaced?.values).toEqual({ 'cell:s1:A2': 'pear pie' });
  expect(sheetReplaceValues(cells({ A1: 'pear' }), 's1', 'apple', 'x')).toBeUndefined();
  expect(sheetReplaceValues(cells({ A1: 'apple' }), 's1', '  ', 'x')).toBeUndefined();
});
