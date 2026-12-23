import { expect, it, vi } from 'vitest';
import {
  sheetCellBorder,
  sheetFormatPatch,
  sheetGridBorder,
  sheetNumberFormat,
  sheetSplitValues,
  sheetDedupeRows,
  sheetFindCell,
  sheetFindMatches,
  sheetAutoColumnWidths,
  sheetAutoRowHeights,
  sheetSortValues,
  sheetNumberFormatOptions,
  stepDecimalPlaces,
  sheetReplaceValues,
  officeSheetTabs,
  sheetCellInputValue,
  sheetCellTextAlign,
  stageSheetCommands
} from './officeSheetEditing';

it('fits wrapped rows and emits the sheet default again after the text shrinks', () => {
  const range = { top: 1, bottom: 2, left: 1, right: 1 };
  const data = new Map([['A1', { value: 'first\nsecond', format: { wrapText: true } }]]);
  expect(sheetAutoRowHeights(data, range, { A: 12 }, 16.8)).toEqual([
    { row: 1, height: 34 },
    { row: 2, height: 16.8 }
  ]);
  data.set('A1', { value: 'short', format: { wrapText: true } });
  expect(sheetAutoRowHeights(data, range, { A: 12 }, 16.8)[0]).toEqual({ row: 1, height: 16.8 });
});

function cells(values: Record<string, string>) {
  return new Map(
    Object.entries(values).map(([cell, value]) => [cell, { cell, value, rawValue: value }])
  );
}

it('deletes duplicate rows bottom-up and keeps the first occurrence', () => {
  const data = cells({ A1: 'a', A2: 'b', A3: 'a', A4: 'c', A5: 'b', A6: 'a' });
  const result = sheetDedupeRows(data, 's1', 'A1:A6', false);
  expect(result?.removed).toBe(3);
  // Duplicates at rows 3, 5, 6 → the consecutive 5–6 merge into one band; highest first.
  expect(result?.commands).toEqual([
    { type: 'deleteRows', sheetId: 's1', atRow: 5, count: 2 },
    { type: 'deleteRows', sheetId: 's1', atRow: 3, count: 1 }
  ]);
  // A header row is skipped, and consecutive duplicates merge into one band.
  const banded = sheetDedupeRows(
    cells({ A1: 'h', A2: 'x', A3: 'y', A4: 'y', A5: 'y' }),
    's1',
    'A1:A5',
    true
  );
  expect(banded?.commands).toEqual([{ type: 'deleteRows', sheetId: 's1', atRow: 4, count: 2 }]);
  // No duplicates → no commands; an unloaded cell refuses the whole edit.
  expect(sheetDedupeRows(cells({ A1: 'a', A2: 'b' }), 's1', 'A1:A2', false)).toEqual({
    commands: [],
    removed: 0
  });
  expect(sheetDedupeRows(new Map(), 's1', 'A1:A3', false)).toBeUndefined();
});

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
    type: 'reorderRangeRows',
    sheetId: 's1',
    range: 'A2:B4',
    sourceRows: [4, 2, 3]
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
    sourceRows: [2, 1, 3, 4]
  });
});

it('reverses the order when descending', () => {
  const sorted = sheetSortValues(cells({ A1: '1', A2: '3', A3: '2' }), 's1', 'A1:A3', true, false);
  expect(sorted?.command).toMatchObject({ sourceRows: [2, 3, 1] });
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
    sourceRows: [3, 4, 2]
  });
  expect(
    sheetSortValues(cells({ A1: 'h', A2: 'x' }), 's1', 'A1:A2', false, true, 3)
  ).toBeUndefined();
});

it('does nothing when the selected range is not fully loaded', () => {
  expect(sheetSortValues(cells({ A1: 'h', A2: '2' }), 's1', 'A1:A3', false, true)).toBeUndefined();
  expect(
    sheetSortValues(cells({ A1: 'b' }), 's1', 'A1:A4', false, false, 0, 'A1:A2')
  ).toBeUndefined();
});

it('sorts blanks that the loaded range covers instead of aborting', () => {
  // Blank cells carry no value, formula or style, so the sheet omits them from
  // its data. Inside the loaded range they are real blanks and sort as ''.
  const sorted = sheetSortValues(
    cells({ A1: 'b', A2: 'c' }),
    's1',
    'A1:A4',
    false,
    false,
    0,
    'A1:A4'
  );
  expect(sorted?.command).toMatchObject({
    range: 'A1:A4',
    sourceRows: [3, 4, 1, 2]
  });
});

it('sorts data rows when the header row is blank but loaded', () => {
  const sorted = sheetSortValues(
    cells({ A2: 'b', A3: 'a' }),
    's1',
    'A1:A3',
    false,
    true,
    0,
    'A1:A3'
  );
  expect(sorted?.command).toMatchObject({
    range: 'A2:A3',
    sourceRows: [3, 2]
  });
});

it('moves numeric-looking identifiers without converting them into numbers', () => {
  const sorted = sheetSortValues(
    cells({ A1: '2', B1: '00123', A2: '1', B2: '1e3' }),
    's1',
    'A1:B2',
    false,
    false
  );
  expect(sorted?.command).toMatchObject({
    sourceRows: [2, 1]
  });
});

it('does not write a selection containing a truncated value', () => {
  const sheet = new Map([
    ['A1', { value: '2' }],
    ['B1', { value: 'partial', truncated: true }],
    ['A2', { value: '1' }],
    ['B2', { value: 'whole' }]
  ]);
  expect(sheetSortValues(sheet, 's1', 'A1:B2', false, false)).toBeUndefined();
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

it('fits multiline cells to the widest line', () => {
  const widths = sheetAutoColumnWidths(cells({ A1: 'short\r\n表格标题\nend', A2: 'another' }), {
    left: 1,
    right: 1,
    top: 1,
    bottom: 2
  });
  expect(widths).toEqual([{ column: 'A', width: 10 }]);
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

it('resolves the built-in ids an untouched workbook leaves without a format code', () => {
  // Text, date and scientific cells reach the client as ids only, because
  // Excel does not redeclare built-in formats in numFmts.
  expect(sheetNumberFormat(49)).toBe('@');
  expect(sheetNumberFormat(14)).toBe('m/d/yyyy');
  expect(sheetNumberFormat(11)).toBe('0.00E+00');
  expect(sheetNumberFormat(21)).toBe('h:mm:ss');
  expect(sheetNumberFormat(40)).toBe('#,##0.00;[Red](#,##0.00)');
  expect(sheetNumberFormat(0)).toBe('');
  expect(sheetFormatPatch({ numberFormatId: 49 })).toEqual({ numberFormat: '@' });
  expect(sheetFormatPatch({ numberFormatId: 14 })).toEqual({ numberFormat: 'm/d/yyyy' });
  // The toolbar select must show that code rather than falling back to 常规.
  expect(sheetNumberFormatOptions(sheetNumberFormat(49)).some(({ value }) => value === '@')).toBe(
    true
  );
  expect(sheetNumberFormatOptions(sheetNumberFormat(14)).at(-1)).toEqual({
    value: 'm/d/yyyy',
    label: 'm/d/yyyy'
  });
});

it('steps decimal places of a numeric format like Excel Increase/Decrease Decimal', () => {
  // General falls back to a plain integer and grows from there.
  expect(stepDecimalPlaces('', 1)).toBe('0.0');
  expect(stepDecimalPlaces('0', 1)).toBe('0.0');
  expect(stepDecimalPlaces('0.0', 1)).toBe('0.00');
  expect(stepDecimalPlaces('0.00', -1)).toBe('0.0');
  expect(stepDecimalPlaces(stepDecimalPlaces('0.00', -1), -1)).toBe('0');
  // Never drops below an integer, never grows past ten decimals.
  expect(stepDecimalPlaces('0', -1)).toBe('0');
  expect(stepDecimalPlaces(`0.${'0'.repeat(10)}`, 1)).toBe(`0.${'0'.repeat(10)}`);
  // A percent keeps its sign; a thousands-separated or date format is left alone.
  expect(stepDecimalPlaces('0%', 1)).toBe('0.0%');
  expect(stepDecimalPlaces('0.00%', -1)).toBe('0.0%');
  expect(stepDecimalPlaces('#,##0.00', 1)).toBe('#,##0.00');
  expect(stepDecimalPlaces('yyyy-mm-dd', 1)).toBe('yyyy-mm-dd');
  expect(stepDecimalPlaces('@', 1)).toBe('@');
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

it('splits the resolved text of shared and inline string cells', () => {
  // The engine reports rawValue as the shared-string index, or '' for inline text.
  const stored = new Map([
    ['A1', { cell: 'A1', value: '张,三', rawValue: '1' }],
    ['A2', { cell: 'A2', value: '李,四,五', rawValue: '' }]
  ]);
  expect(sheetSplitValues(stored, 's1', 'A1:A2', 'comma', 'A1:C2')?.command).toMatchObject({
    values: [
      ['张', '三', ''],
      ['李', '四', '五']
    ]
  });
  // An inline destination cell that holds text is not empty.
  const occupied = new Map([
    ['A1', { cell: 'A1', value: 'x,y', rawValue: '' }],
    ['B1', { cell: 'B1', value: 'keep', rawValue: '' }]
  ]);
  expect(sheetSplitValues(occupied, 's1', 'A1', 'comma', 'A1:C2')).toBeUndefined();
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
    expect.arrayContaining(['"¥"#,##0.00', '0.00E+00', 'yyyy-mm-dd hh:mm', 'hh:mm:ss', '@'])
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

it('replaces complete cells without overwriting truncated cell content', () => {
  const source = new Map([
    ['A1', { value: 'draft preview', truncated: true }],
    ['A2', { value: 'draft' }],
    ['B1', { value: 'unrelated', truncated: true }]
  ]);
  expect(sheetFindMatches(source, 'draft')).toEqual(['A1', 'A2']);
  const replaced = sheetReplaceValues(source, 's1', 'draft', 'final');
  expect(replaced).toEqual({
    commands: [{ type: 'setRangeValues', sheetId: 's1', range: 'A2', values: [['final']] }],
    values: { 'cell:s1:A2': 'final' },
    replaced: 1,
    skippedTruncated: 1
  });
  expect(
    sheetReplaceValues(
      new Map([['A1', { value: 'draft preview', truncated: true }]]),
      's1',
      'draft',
      'final'
    )
  ).toBeUndefined();
  expect(
    sheetReplaceValues(
      new Map([
        ['A1', { value: 'foo', truncated: true }],
        ['A2', { value: 'foo', truncated: true }],
        ['A3', { value: 'foo' }]
      ]),
      's1',
      'foo',
      'bar'
    )
  ).toEqual({
    commands: [{ type: 'setRangeValues', sheetId: 's1', range: 'A3', values: [['bar']] }],
    values: { 'cell:s1:A3': 'bar' },
    replaced: 1,
    skippedTruncated: 2
  });
  expect(
    sheetReplaceValues(
      new Map([
        ['A1', { value: 'Σ', truncated: true }],
        ['A2', { value: 'Σ', truncated: true }],
        ['A3', { value: 'Σ' }]
      ]),
      's1',
      'ς',
      'x'
    )
  ).toEqual({
    commands: [{ type: 'setRangeValues', sheetId: 's1', range: 'A3', values: [['x']] }],
    values: { 'cell:s1:A3': 'x' },
    replaced: 1,
    skippedTruncated: 2
  });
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

it('fits rows to the text they wrap into at the current column width', () => {
  const source: Parameters<typeof sheetAutoRowHeights>[0] = cells({
    A1: '短',
    A2: '这是一段很长的中文文字需要换行',
    A3: 'line one\nline two\nline three'
  });
  source.get('A2')!.format = { wrapText: true };
  const heights = sheetAutoRowHeights(source, { left: 1, right: 1, top: 1, bottom: 3 }, { A: 10 });
  // Single-line rows use the baseline and multi-line rows grow.
  expect(heights).toEqual([
    { row: 1, height: 15 },
    { row: 2, height: 45 },
    { row: 3, height: 45 }
  ]);
});

it('falls back to the default column width when the sheet does not report one', () => {
  const source: Parameters<typeof sheetAutoRowHeights>[0] = new Map([
    ['A1', { value: 'x'.repeat(20), format: { wrapText: true } }]
  ]);
  const heights = sheetAutoRowHeights(source, {
    left: 1,
    right: 1,
    top: 1,
    bottom: 1
  });
  // 20 characters over the 8.43 default wraps into three lines.
  expect(heights).toEqual([{ row: 1, height: 45 }]);
});

it('fits large fonts and takes the tallest cell rather than the most lines', () => {
  const source: Parameters<typeof sheetAutoRowHeights>[0] = new Map([
    ['A1', { value: 'a\nb', format: { fontSizePt: 24 } }],
    ['B1', { value: 'a\nb\nc', format: { fontSizePt: 11 } }],
    ['A2', { value: 'a', format: { fontSizePt: 24 } }],
    ['A3', { value: 'a\n'.repeat(40), format: { fontSizePt: 24 } }]
  ]);
  expect(
    sheetAutoRowHeights(source, { left: 1, right: 2, top: 1, bottom: 3 }, { A: 50, B: 50 })
  ).toEqual([
    { row: 1, height: 66 },
    { row: 2, height: 33 },
    { row: 3, height: 409 }
  ]);
});

it('accounts for larger glyphs when estimating wrapped lines', () => {
  const source: Parameters<typeof sheetAutoRowHeights>[0] = new Map([
    ['A1', { value: 'abcdefgh', format: { fontSizePt: 22, wrapText: true } }]
  ]);
  expect(sheetAutoRowHeights(source, { left: 1, right: 1, top: 1, bottom: 1 }, { A: 8 })).toEqual([
    { row: 1, height: 60 }
  ]);
});

it('wraps long text only when wrapText is enabled and always counts explicit breaks', () => {
  const source: Parameters<typeof sheetAutoRowHeights>[0] = new Map([
    ['A1', { value: 'x'.repeat(20) }],
    ['A2', { value: 'x'.repeat(20), format: { wrapText: false } }],
    ['A3', { value: 'x'.repeat(20), format: { wrapText: true } }],
    ['A4', { value: 'long first line\nlong second line', format: { wrapText: false } }]
  ]);
  expect(sheetAutoRowHeights(source, { left: 1, right: 1, top: 1, bottom: 4 }, { A: 8 })).toEqual([
    { row: 1, height: 15 },
    { row: 2, height: 15 },
    { row: 3, height: 45 },
    { row: 4, height: 30 }
  ]);
});

it('splits the workbook tabs into the visible strip and the unhide menu', () => {
  const sheets = [
    { sheetId: 's1', name: '汇总', rowCount: 1, cells: [] },
    { sheetId: 's2', name: '明细', rowCount: 1, cells: [], hidden: true },
    { sheetId: 's3', name: '草稿', rowCount: 1, cells: [] }
  ];
  const { visible, hidden } = officeSheetTabs(sheets);
  expect(visible.map((sheet) => sheet.name)).toEqual(['汇总', '草稿']);
  // Hidden tabs keep workbook order so unhiding restores the original strip.
  expect(hidden.map((sheet) => sheet.name)).toEqual(['明细']);
  expect(officeSheetTabs([])).toEqual({ visible: [], hidden: [] });
});

it('finds, navigates, and replaces the same Unicode case variants', () => {
  const source = cells({ A1: 'Σ', B1: 'ς', C1: 'unrelated' });
  expect(sheetFindMatches(source, ' ς ')).toEqual(['A1', 'B1']);
  expect(sheetFindCell(source, ' ς ')).toBe('A1');
  expect(sheetFindCell(source, ' ς ', 'A1')).toBe('B1');
  expect(sheetFindCell(source, ' ς ', 'B1')).toBe('A1');
  expect(sheetReplaceValues(source, 's1', ' ς ', '$&')?.values).toEqual({
    'cell:s1:A1': '$&',
    'cell:s1:B1': '$&'
  });
});

it('treats regex punctuation literally during find as well as replacement', () => {
  const source = cells({ A1: 'f(Σ)', B1: 'f[Σ]', C1: 'a.ς', D1: 'axσ' });
  expect(sheetFindMatches(source, '(ς)')).toEqual(['A1']);
  expect(sheetFindMatches(source, 'a.Σ')).toEqual(['C1']);
  expect(sheetReplaceValues(source, 's1', 'a.Σ', 'x')?.values).toEqual({
    'cell:s1:C1': 'x'
  });
});

it('matches dotted capital I with its decomposed lowercase form without conflating plain i', () => {
  const source = cells({ A1: 'İ', B1: 'i\u0307', C1: 'I\u0307', D1: 'i', E1: 'I' });
  expect(sheetFindMatches(source, 'İ')).toEqual(['A1', 'B1', 'C1']);
  expect(sheetFindMatches(source, 'i\u0307')).toEqual(['A1', 'B1', 'C1']);
  expect(sheetFindMatches(source, 'i')).toEqual(['D1', 'E1']);
  expect(sheetReplaceValues(source, 's1', 'İ', 'x')?.values).toEqual({
    'cell:s1:A1': 'x',
    'cell:s1:B1': 'x',
    'cell:s1:C1': 'x'
  });
  expect(sheetReplaceValues(source, 's1', 'i\u0307', 'y')?.values).toEqual({
    'cell:s1:A1': 'y',
    'cell:s1:B1': 'y',
    'cell:s1:C1': 'y'
  });
  expect(sheetReplaceValues(source, 's1', 'i', 'z')?.values).toEqual({
    'cell:s1:D1': 'z',
    'cell:s1:E1': 'z'
  });
});

it('matches special simple-case-folding pairs and leading combining-dot boundaries consistently', () => {
  for (const length of [1, 501]) {
    const pairs = cells({
      A1: 'ﬅ'.repeat(length),
      B1: 'ΐ'.repeat(length),
      C1: 'ΰ'.repeat(length),
      D1: 'ẞ'.repeat(length)
    });
    expect(sheetFindMatches(pairs, 'ﬆ'.repeat(length))).toEqual(['A1']);
    expect(sheetFindMatches(pairs, 'ΐ'.repeat(length))).toEqual(['B1']);
    expect(sheetFindMatches(pairs, 'ΰ'.repeat(length))).toEqual(['C1']);
    expect(sheetFindMatches(pairs, 'ß'.repeat(length))).toEqual(['D1']);
    expect(sheetReplaceValues(pairs, 's1', 'ﬆ'.repeat(length), 'x')?.values).toEqual({
      'cell:s1:A1': 'x'
    });
    expect(sheetReplaceValues(pairs, 's1', 'ß'.repeat(length), 'y')?.values).toEqual({
      'cell:s1:D1': 'y'
    });
  }
  const dottedTail = 'a'.repeat(500);
  const dottedCells = cells({ A1: `i\u0307${dottedTail}`, B1: `a\u0307${dottedTail}` });
  expect(sheetFindMatches(dottedCells, `\u0307${'a'.repeat(499)}`)).toEqual(['B1']);
  expect(sheetFindMatches(dottedCells, `\u0307${dottedTail}`)).toEqual(['B1']);
  expect(sheetReplaceValues(dottedCells, 's1', `\u0307${dottedTail}`, 'x')?.values).toEqual({
    'cell:s1:B1': 'ax'
  });
});

it('skips replacements that would exceed the cell character limit without throwing RangeError', () => {
  expect(
    sheetReplaceValues(cells({ A1: 'a'.repeat(32767), B1: 'a' }), 's1', 'a', 'x'.repeat(16385))
  ).toEqual({
    commands: [
      { type: 'setRangeValues', sheetId: 's1', range: 'B1', values: [['x'.repeat(16385)]] }
    ],
    values: { 'cell:s1:B1': 'x'.repeat(16385) },
    replaced: 1,
    skippedTruncated: 0
  });
  expect(sheetReplaceValues(cells({ A1: 'a' }), 's1', 'a', 'x'.repeat(32768))).toBeUndefined();
});

it('handles oversized, large-viewport, and repetitive near-miss queries cleanly', () => {
  const emojis = '😀'.repeat(20000);
  const dotted = 'İ'.repeat(8000);
  const decomposedDotted = 'i\u0307'.repeat(8000);
  const source = cells({ A1: '中', B1: emojis, C1: 'a', D1: decomposedDotted });
  expect(sheetFindMatches(source, emojis)).toEqual(['B1']);
  expect(sheetReplaceValues(source, 's1', emojis, 'x')?.values).toEqual({ 'cell:s1:B1': 'x' });
  expect(sheetFindMatches(source, dotted)).toEqual(['D1']);
  expect(sheetReplaceValues(source, 's1', dotted, 'y')?.values).toEqual({ 'cell:s1:D1': 'y' });
  expect(sheetFindMatches(cells({ A1: `${'a'.repeat(501)}b` }), `${'a'.repeat(500)}b`)).toEqual([
    'A1'
  ]);
  const repetitiveAscii = new Map(
    Array.from({ length: 8 }, (_, index) => [`A${index + 1}`, { value: 'a'.repeat(32767) }])
  );
  expect(sheetFindMatches(repetitiveAscii, `${'a'.repeat(16000)}b`)).toEqual([]);
  const repetitiveDotted = new Map([
    ['A1', { value: 'i\u0307'.repeat(32767) }],
    ['A2', { value: 'i\u0307'.repeat(32767) }]
  ]);
  expect(sheetFindMatches(repetitiveDotted, `${'İ'.repeat(16000)}b`)).toEqual([]);
  const largeDotted = new Map(
    Array.from({ length: 100 }, (_, index) => [`A${index + 1}`, { value: 'i\u0307'.repeat(16383) }])
  );
  expect(sheetFindMatches(largeDotted, `${'İ'.repeat(499)}b`)).toEqual([]);
  const largeAsciiMisses = new Map(
    Array.from({ length: 1000 }, (_, index) => [`A${index + 1}`, { value: 'b'.repeat(32767) }])
  );
  expect(sheetFindMatches(largeAsciiMisses, 'a')).toEqual([]);
  const distinctCjk = Array.from({ length: 5000 }, (_, index) =>
    String.fromCharCode(0x4e00 + index)
  ).join('');
  const cjkCells = cells({ A1: distinctCjk, B1: `${distinctCjk}I` });
  expect(sheetFindMatches(cjkCells, 'i')).toEqual(['B1']);
  expect(sheetFindMatches(cjkCells, 'i')).toEqual(['B1']);
  const distinctAstral = Array.from({ length: 5000 }, (_, index) =>
    String.fromCodePoint(0x20000 + index)
  ).join('');
  const astralCells = cells({ A1: distinctAstral, B1: `${distinctAstral}I` });
  expect(sheetFindMatches(astralCells, 'i')).toEqual(['B1']);
  expect(sheetFindMatches(astralCells, 'i')).toEqual(['B1']);
  const largeRepetitiveIMisses = new Map(
    Array.from({ length: 100 }, (_, index) => [`A${index + 1}`, { value: 'i'.repeat(32767) }])
  );
  const regexpSpy = vi.spyOn(globalThis, 'RegExp');
  try {
    regexpSpy.mockClear();
    expect(sheetFindMatches(largeRepetitiveIMisses, `${'I'.repeat(63)}b`)).toEqual([]);
    expect(sheetFindMatches(cells({ A1: 'a' }), 'i')).toEqual([]);
    expect(sheetFindMatches(cells({ A1: 'a' }), 'İ')).toEqual([]);
    expect(sheetFindMatches(cells({ A1: 'a' }), '\u0307')).toEqual([]);
    expect(sheetFindMatches(cells({ A1: 'a' }), 'a'.repeat(501))).toEqual([]);
    expect(regexpSpy).not.toHaveBeenCalled();
  } finally {
    regexpSpy.mockRestore();
  }
  expect(
    sheetReplaceValues(
      cells({ A1: `${'Σ'.repeat(501)}ς`, A2: `${'ẞ'.repeat(501)}ı` }),
      's1',
      `${'ς'.repeat(501)}Σ`,
      'ok'
    )?.values
  ).toEqual({ 'cell:s1:A1': 'ok' });
  expect(sheetFindMatches(cells({ A1: 'word' }), 'a'.repeat(70000))).toEqual([]);
  expect(sheetFindCell(cells({ A1: 'word' }), 'a'.repeat(32768))).toBeUndefined();
  expect(sheetReplaceValues(cells({ A1: 'word' }), 's1', 'a'.repeat(70000), 'x')).toBeUndefined();
});

it('normalizes 15-significant-digit decimals identically and reconciles staged sheet ranges', () => {
  expect(sheetCellInputValue('12345678901234.5')).toBe(12345678901234.5);
  expect(sheetCellInputValue('1234567890123456')).toBe('1234567890123456');
  expect(sheetCellInputValue('00123')).toBe('00123');

  let staged = stageSheetCommands({}, 'paste:s1:A1:C3', [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:C3',
      values: [
        ['1', '2', '3'],
        ['4', '=1+1', '6'],
        ['7', '8', '9']
      ],
      parseFormulas: true
    }
  ]);
  staged = stageSheetCommands(staged, 'cell:s1:B2', []);
  expect(staged['paste:s1:A1:C3']).toEqual([
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:C1',
      values: [['1', '2', '3']],
      parseFormulas: true
    },
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A2:A2',
      values: [['4']],
      parseFormulas: true
    },
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'C2:C2',
      values: [['6']],
      parseFormulas: true
    },
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A3:C3',
      values: [['7', '8', '9']],
      parseFormulas: true
    }
  ]);
  // Corner cut, full cover deletion, cross-sheet isolation, and non-range command passthrough.
  let edge = stageSheetCommands(
    {
      'cell-format:s1:A1:bold': [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true }],
      'paste:s2:A1:B2': [
        {
          type: 'setRangeValues',
          sheetId: 's2',
          range: 'A1:B2',
          values: [
            ['x', 'y'],
            ['z', 'w']
          ]
        }
      ],
      'paste:s1:A1:B2': [
        {
          type: 'setRangeValues',
          sheetId: 's1',
          range: 'A1:B2',
          values: [
            ['1', '2'],
            ['3', '4']
          ]
        }
      ]
    },
    'cell:s1:A1',
    []
  );
  expect(edge['paste:s1:A1:B2']).toEqual([
    { type: 'setRangeValues', sheetId: 's1', range: 'B1:B1', values: [['2']] },
    { type: 'setRangeValues', sheetId: 's1', range: 'A2:B2', values: [['3', '4']] }
  ]);
  expect(edge['cell-format:s1:A1:bold']).toEqual([
    { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true }
  ]);
  expect(edge['paste:s2:A1:B2']).toHaveLength(1);
  // cutCellEntries: range paste removes covered cell: entries while preserving uncovered ones.
  edge = stageSheetCommands(
    {
      'cell:s1:A1': [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: 'old' }],
      'cell:s1:D1': [{ type: 'setTableCell', sheetId: 's1', cell: 'D1', value: 'keep' }]
    },
    'paste:s1:A1:B2',
    [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B2',
        values: [
          ['p1', 'p2'],
          ['p3', 'p4']
        ]
      }
    ]
  );
  expect(edge['cell:s1:A1']).toBeUndefined();
  expect(edge['cell:s1:D1']).toEqual([
    { type: 'setTableCell', sheetId: 's1', cell: 'D1', value: 'keep' }
  ]);
  // Full-cover clear deletes superseded paste: entry.
  edge = stageSheetCommands(edge, 'clear:s1:A1:C3', [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A1:C3',
      values: Array.from({ length: 3 }, () => [null, null, null])
    }
  ]);
  expect(edge['paste:s1:A1:B2']).toBeUndefined();
  // Non-empty write after clear keeps clear: ahead of the write so formulas can be overwritten;
  // restoring original (empty commands) still cuts the restored cell out of clear:.
  const clearedThenPasted = stageSheetCommands(edge, 'cell:s1:A1', [
    { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: 'plain' }
  ]);
  expect(Object.keys(clearedThenPasted)).toEqual(['cell:s1:D1', 'clear:s1:A1:C3', 'cell:s1:A1']);
  const clearedThenRestored = stageSheetCommands(edge, 'cell:s1:A1', []);
  expect(clearedThenRestored['clear:s1:A1:C3']).toEqual([
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'B1:C1',
      values: [[null, null]]
    },
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'A2:C3',
      values: [
        [null, null, null],
        [null, null, null]
      ]
    }
  ]);
});

it('maps Excel-only horizontal alignments to a CSS text-align value', () => {
  // The engine passes alignment@horizontal through verbatim, so imported sheets
  // can carry values CSS does not know.
  expect(sheetCellTextAlign('left')).toBe('left');
  expect(sheetCellTextAlign('center')).toBe('center');
  expect(sheetCellTextAlign('right')).toBe('right');
  expect(sheetCellTextAlign('justify')).toBe('justify');
  expect(sheetCellTextAlign('distributed')).toBe('justify');
  expect(sheetCellTextAlign('centerContinuous')).toBe('center');
  // fill has no CSS equivalent; undefined leaves the cell on its default.
  expect(sheetCellTextAlign('fill')).toBeUndefined();
  expect(sheetCellTextAlign(undefined)).toBeUndefined();
});

it('draws stored cell rules on their own sides and keeps the active ring beside them', () => {
  const ruled = { border: 'thin', borderEdges: { bottom: 'thin #E1E5EA', left: 'dashed' } };
  expect(sheetCellBorder(ruled)).toEqual({
    borderBottom: '1px solid #E1E5EA',
    borderLeft: '1px dashed currentColor'
  });
  expect(sheetCellBorder({ border: 'double' }, '#000')).toEqual({ border: '3px double #000' });
  expect(sheetGridBorder(ruled, true, (color) => color.toLowerCase())).toEqual({
    borderLeft: '1px dashed currentColor',
    boxShadow: 'var(--office-active-cell-ring), inset 0px -1px 0 0 #e1e5ea'
  });
  expect(sheetFormatPatch(ruled)).toEqual({});
});
