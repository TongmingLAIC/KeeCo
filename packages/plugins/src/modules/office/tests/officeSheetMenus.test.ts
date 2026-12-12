import { expect, it, vi } from 'vitest';

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (message: string, values: Record<string, string> = {}) =>
      message.replace(/{{(\w+)}}/g, (_, key: string) => values[key] ?? `{{${key}}}`)
  };
});
import {
  officeSheetCommonFunctionItems,
  officeSheetFormulaItems,
  officeSheetFreezeItems,
  officeSheetRangeHidden,
  officeSheetInsertItems,
  officeSheetDeleteItems,
  officeSheetQuickDataItems,
  officeSheetRowsHidden,
  officeSheetViewItems,
  sheetResizeDisabled
} from '../client/officeSheetMenus';

type Item = {
  label?: unknown;
  disabled?: boolean;
  type?: string;
  checked?: boolean;
  onClick?: () => void;
};

function labels(items: unknown): string[] {
  return ((items ?? []) as Item[]).map((item) => String(item.label));
}

it('keeps freeze entries disabled when no command runner is supplied', () => {
  const items = officeSheetFreezeItems('C4') as Item[];
  expect(items).toHaveLength(4);
  expect(items.every((item) => item.disabled === true)).toBe(true);
  expect(items.every((item) => item.onClick === undefined)).toBe(true);
  expect(labels(items)).toEqual(['冻结首行', '冻结首列', '冻结至第4行C列', '取消冻结']);
});

it('runs real freezePanes commands when a runner is supplied', () => {
  const freeze = vi.fn();
  const items = officeSheetFreezeItems('C4', freeze, false) as Item[];
  items[0]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(1, 0);
  items[1]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(0, 1);
  items[2]!.onClick!();
  // Excel freezes the rows above and the columns left of C4 (rows 1–3, A–B);
  // C4 itself stays the first scrollable cell.
  expect(freeze).toHaveBeenLastCalledWith(3, 2);
  items[3]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(0, 0);
});

it('disables every freeze entry when the sheet is not editable', () => {
  const freeze = vi.fn();
  const items = officeSheetFreezeItems('C4', freeze, true) as Item[];
  expect(items.every((item) => item.disabled === true)).toBe(true);
});

it('threads the freeze runner through the view submenu', () => {
  const freeze = vi.fn();
  const view = officeSheetViewItems('B2', freeze, false) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const freezeGroup = view.find((item) => item.key === 'view-freeze')!;
  freezeGroup.children![0]!.onClick!();
  expect(freeze).toHaveBeenLastCalledWith(1, 0);
});

it('runs real setRowHeight / setColumnWidth commands when a resize runner is supplied', () => {
  const resize = vi.fn();
  const view = officeSheetViewItems('B2', vi.fn(), false, undefined, true, resize, false) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const sizeGroup = view.find((item) => item.key === 'view-size')!;
  // children[0] is the row-height preset submenu injected by the view menu.
  const row = sizeGroup.children![1]!;
  expect(row.disabled).toBe(false);
  row.onClick!();
  expect(resize).toHaveBeenLastCalledWith('row');
  const column = sizeGroup.children![3]!;
  column.onClick!();
  expect(resize).toHaveBeenLastCalledWith('column');
  const restore = sizeGroup.children![4]!;
  restore.onClick!();
  expect(resize).toHaveBeenLastCalledWith('defaultWidth');
  // Every automatic fit measures the loaded text, so all of them run real
  // commands instead of staying pending.
  const autoRow = sizeGroup.children![2]!;
  expect(autoRow.disabled).toBe(false);
  autoRow.onClick!();
  expect(resize).toHaveBeenLastCalledWith('autoHeight');
  const autoColumn = sizeGroup.children![5]!;
  expect(autoColumn.disabled).toBe(false);
  autoColumn.onClick!();
  expect(resize).toHaveBeenLastCalledWith('autoWidth');
  const autoBoth = sizeGroup.children![6]!;
  expect(autoBoth.disabled).toBe(false);
  autoBoth.onClick!();
  expect(resize).toHaveBeenLastCalledWith('autoBoth');
});

it('disables each resize item according to its command capability and lock state', () => {
  const resize = vi.fn();
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    resize,
    (kind) => kind !== 'row'
  ) as Array<{ key?: string; children?: Item[] }>;
  const sizeGroup = view.find((item) => item.key === 'view-size')!;
  expect(sizeGroup.children![1]!.disabled).toBe(false);
  expect(sizeGroup.children![3]!.disabled).toBe(true);
  expect(sizeGroup.children![4]!.disabled).toBe(true);

  const lockedView = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    resize,
    () => true
  ) as Array<{ key?: string; children?: Item[] }>;
  const lockedSizeGroup = lockedView.find((item) => item.key === 'view-size')!;
  expect(lockedSizeGroup.children![1]!.disabled).toBe(true);
  expect(lockedSizeGroup.children![3]!.disabled).toBe(true);
  expect(lockedSizeGroup.children![4]!.disabled).toBe(true);
});

it('requires a selection, an editable sheet, and the matching sizing command', () => {
  expect(sheetResizeDisabled('row', true, false, ['setRowHeight'])).toBe(false);
  expect(sheetResizeDisabled('row', true, false, ['setColumnWidth'])).toBe(true);
  expect(sheetResizeDisabled('column', true, false, ['setRowHeight'])).toBe(true);
  expect(sheetResizeDisabled('defaultWidth', true, false, ['setColumnWidth'])).toBe(false);
  expect(sheetResizeDisabled('autoHeight', true, false, ['setRowHeight'])).toBe(false);
  expect(sheetResizeDisabled('autoBoth', true, false, ['setColumnWidth'])).toBe(true);
  expect(sheetResizeDisabled('autoBoth', true, false, ['setColumnWidth', 'setRowHeight'])).toBe(
    false
  );
  expect(sheetResizeDisabled('column', true, true, ['setColumnWidth'])).toBe(true);
  expect(sheetResizeDisabled('column', false, false, ['setColumnWidth'])).toBe(true);
});

it('runs the common function shortcuts when an inserter is supplied', () => {
  const insert = vi.fn();
  const items = officeSheetCommonFunctionItems(insert, false) as Item[];
  const sum = items[0]!;
  expect(sum.disabled).toBe(false);
  sum.onClick!();
  expect(insert).toHaveBeenLastCalledWith('SUM');
  const average = items[1]!;
  average.onClick!();
  expect(insert).toHaveBeenLastCalledWith('AVERAGE');
  // LOOKUP/INT/ISNA and 更多函数 stay roadmap entries.
  expect(items.slice(5).every((item) => item.disabled === true)).toBe(true);
});

it('keeps the common function shortcuts disabled when the sheet is locked', () => {
  const insert = vi.fn();
  const items = officeSheetCommonFunctionItems(insert, true) as Item[];
  expect(items.slice(0, 5).every((item) => item.disabled === true)).toBe(true);
});

it('runs the zoom entries when a zoom handler is supplied', () => {
  const onZoom = vi.fn();
  const view = officeSheetViewItems('B2', vi.fn(), false, undefined, true, undefined, false, {
    current: 100,
    onZoom
  }) as Array<{
    key?: string;
    children?: Array<Item & { label?: string }>;
  }>;
  const zoomGroup = view.find((item) => item.key === 'view-zoom')!;
  expect(zoomGroup.children![0]!.disabled).toBe(false);
  // The current zoom is marked so the reader can see which one is active.
  expect(String(zoomGroup.children![3]!.label)).toContain('✓');
  zoomGroup.children![0]!.onClick!();
  expect(onZoom).toHaveBeenLastCalledWith(25);
  zoomGroup.children![6]!.onClick!();
  expect(onZoom).toHaveBeenLastCalledWith(200);
});

it('toggles gridlines through the view submenu when a handler is supplied', () => {
  const onToggleGridlines = vi.fn();
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    {
      gridlines: true,
      onToggleGridlines
    }
  ) as Array<Item & { key?: string; label?: unknown }>;
  const grid = view.find((item) => item.key === 'view-grid')!;
  expect(grid.disabled).not.toBe(true);
  expect(String(grid.label)).toBe('隐藏网格线');
  grid.onClick!();
  expect(onToggleGridlines).toHaveBeenCalled();
});

it('toggles the dark sheet palette through the view submenu when a handler is supplied', () => {
  const onToggleDark = vi.fn();
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    { dark: false, onToggleDark }
  ) as Array<{ key?: string; children?: Array<Item & { label?: unknown }> }>;
  const theme = view.find((item) => item.key === 'view-theme')!;
  expect(String(theme.children![0]!.label)).toContain('✓');
  theme.children![1]!.onClick!();
  expect(onToggleDark).toHaveBeenCalledTimes(1);
  // Selecting the already-active light mode is a no-op.
  theme.children![0]!.onClick!();
  expect(onToggleDark).toHaveBeenCalledTimes(1);
});

it('offers smart invert only in dark mode and runs it when clicked', () => {
  const onToggleInvert = vi.fn();
  const build = (dark: boolean, invert: boolean) =>
    officeSheetViewItems('B2', vi.fn(), false, undefined, true, undefined, false, undefined, {
      dark,
      invert,
      onToggleDark: vi.fn(),
      onToggleInvert
    }) as Array<{ key?: string; children?: Array<Item & { label?: unknown }> }>;
  const light = build(false, false).find((item) => item.key === 'view-theme')!;
  const lightInvert = light.children!.find(
    (child: Item & { key?: string }) => child.key === 'view-theme:invert'
  )!;
  expect(lightInvert.disabled).toBe(true);

  const dark = build(true, true).find((item) => item.key === 'view-theme')!;
  const darkInvert = dark.children!.find(
    (child: Item & { key?: string }) => child.key === 'view-theme:invert'
  )!;
  expect(darkInvert.disabled).not.toBe(true);
  expect(String(darkInvert.label)).toContain('✓');
  darkInvert.onClick!();
  expect(onToggleInvert).toHaveBeenCalledTimes(1);
});

it('switches between light, dark and system themes with a single active check', () => {
  const onSetThemeMode = vi.fn();
  const build = (themeMode: 'light' | 'dark' | 'system') =>
    officeSheetViewItems('B2', vi.fn(), false, undefined, true, undefined, false, undefined, {
      themeMode,
      onSetThemeMode,
      onToggleInvert: vi.fn()
    }) as Array<{ key?: string; children?: Array<Item & { label?: unknown }> }>;
  const theme = build('light').find((item) => item.key === 'view-theme')!;
  const labels = theme.children!.map((child) => String(child.label));
  expect(labels).toEqual(['✓ 浅色模式', '深色模式', '跟随系统', '表格智能反色']);
  const byKey = (mode: 'light' | 'dark' | 'system') =>
    theme.children!.find((child: Item & { key?: string }) => child.key === `view-theme:${mode}`)!;

  byKey('system').onClick!();
  expect(onSetThemeMode).toHaveBeenLastCalledWith('system');
  byKey('dark').onClick!();
  expect(onSetThemeMode).toHaveBeenLastCalledWith('dark');
  // Re-selecting the active mode is a no-op.
  onSetThemeMode.mockClear();
  byKey('light').onClick!();
  expect(onSetThemeMode).not.toHaveBeenCalled();

  // 'system' resolves to dark at runtime, so smart invert stays available.
  const system = build('system').find((item) => item.key === 'view-theme')!;
  const invert = system.children!.find(
    (child: Item & { key?: string }) => child.key === 'view-theme:invert'
  )!;
  expect(invert.disabled).not.toBe(true);
});

it('toggles the filter through the view submenu when a handler is supplied', () => {
  const onToggle = vi.fn();
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    { enabled: false, onToggle }
  ) as Array<Item & { key?: string; label?: unknown }>;
  const entry = view.find((item) => item.key === 'view-filter')!;
  expect(entry.disabled).not.toBe(true);
  expect(String(entry.label)).toBe('筛选');
  entry.onClick!();
  expect(onToggle).toHaveBeenCalled();
});

it('labels the filter entry as 取消筛选 once a filter is applied', () => {
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    { enabled: true, onToggle: vi.fn() }
  ) as Array<Item & { key?: string; label?: unknown }>;
  const entry = view.find((item) => item.key === 'view-filter')!;
  expect(String(entry.label)).toBe('取消筛选');
});

it('keeps the filter entry disabled without an editable selection', () => {
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    { enabled: false, onToggle: vi.fn(), disabled: true }
  ) as Array<Item & { key?: string }>;
  const entry = view.find((item) => item.key === 'view-filter')!;
  expect(entry.disabled).toBe(true);
});

it('keeps the filter entry as a pending leaf without a handler', () => {
  const view = officeSheetViewItems('B2') as Array<Item & { key?: string }>;
  const entry = view.find((item) => item.key === 'view-filter')!;
  expect(entry.disabled).toBe(true);
  expect(entry.onClick).toBeUndefined();
});

it('labels the gridline entry as 显示网格线 once gridlines are hidden', () => {
  const view = officeSheetViewItems(
    'B2',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    {
      gridlines: false,
      onToggleGridlines: vi.fn()
    }
  ) as Array<Item & { key?: string; label?: unknown }>;
  const grid = view.find((item) => item.key === 'view-grid')!;
  expect(String(grid.label)).toBe('显示网格线');
});

it('keeps the gridline entry disabled without a handler', () => {
  const view = officeSheetViewItems('B2') as Array<Item & { key?: string }>;
  const grid = view.find((item) => item.key === 'view-grid')!;
  expect(grid.disabled).toBe(true);
  expect(grid.onClick).toBeUndefined();
});

it('adds a hide-columns entry that flips between hide and show', () => {
  const onToggle = vi.fn();
  const view = (hidden: boolean) =>
    officeSheetViewItems(
      'A1',
      vi.fn(),
      false,
      undefined,
      true,
      undefined,
      false,
      undefined,
      undefined,
      { hidden, onToggle }
    ) as Array<{ key?: string; label?: string; disabled?: boolean; onClick?: () => void }>;
  const hide = view(false).find((item) => item.key === 'view-hide-columns')!;
  expect(hide.label).toBe('隐藏列');
  expect(hide.disabled).toBe(false);
  hide.onClick!();
  expect(onToggle).toHaveBeenCalledTimes(1);
  const show = view(true).find((item) => item.key === 'view-hide-columns')!;
  expect(show.label).toBe('显示列');
});

it('detects a fully hidden selected column range', () => {
  expect(officeSheetRangeHidden('A1:B3', ['A', 'B'])).toBe(true);
  expect(officeSheetRangeHidden('A1:B3', ['A'])).toBe(false);
  expect(officeSheetRangeHidden('A1', ['A'])).toBe(true);
  expect(officeSheetRangeHidden('A1:C2', [])).toBe(false);
});

it('offers the chart types through the insert menu when a handler is supplied', () => {
  const insertChart = vi.fn();
  const items = officeSheetInsertItems('A1:B3', false, insertChart) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const chart = items.find((item) => item.key === 'insert-chart')!;
  expect(chart.children!.map((item) => String(item.label))).toEqual([
    '柱形图',
    '条形图',
    '折线图',
    '面积图',
    '饼图',
    '圆环图'
  ]);
  chart.children![4]!.onClick!();
  expect(insertChart).toHaveBeenLastCalledWith('pie', false);
  chart.children![5]!.onClick!();
  expect(insertChart).toHaveBeenLastCalledWith('doughnut', false);
});

it('adds a data-label toggle that forwards showValues with the chosen chart', () => {
  const insertChart = vi.fn();
  const onToggleShowValues = vi.fn();
  const items = officeSheetInsertItems('A1:B3', false, insertChart, {
    showValues: false,
    onToggleShowValues
  }) as Array<{ key?: string; children?: Item[] }>;
  const chart = items.find((item) => item.key === 'insert-chart')!;
  const [labels, divider, ...kinds] = chart.children!;
  expect(String(labels!.label)).toBe('显示数据标签');
  expect(divider!.type).toBe('divider');
  labels!.onClick!();
  expect(onToggleShowValues).toHaveBeenCalledWith(true);
  kinds[0]!.onClick!();
  expect(insertChart).toHaveBeenLastCalledWith('column', false);
});

it('keeps the chart entry as a pending leaf without a handler', () => {
  const items = officeSheetInsertItems('A1:B3') as Array<{
    key?: string;
    disabled?: boolean;
    children?: unknown;
  }>;
  const chart = items.find((item) => item.key === 'insert-chart')!;
  expect(chart.disabled).toBe(true);
  expect(chart.children).toBeUndefined();
});

it.each(['A1:A3', 'A1:C1', 'invalid'])(
  'disables all chart types for an incompatible range %s',
  (range) => {
    const insertChart = vi.fn();
    const items = officeSheetInsertItems(range, false, insertChart) as Array<
      Item & { key?: string; children?: Item[] }
    >;
    const chart = items.find((item) => item.key === 'insert-chart')!;
    expect(chart.disabled).toBe(true);
    for (const item of chart.children!) {
      expect(item.disabled).toBe(true);
      item.onClick!();
    }
    expect(insertChart).not.toHaveBeenCalled();
  }
);

it.each([false, true])(
  'disables only pie and doughnut for multiple value columns (quick=%s)',
  (quick) => {
    const insertChart = vi.fn();
    const items = officeSheetInsertItems('A1:C3', quick, insertChart) as Array<
      Item & { key?: string; children?: Item[] }
    >;
    const chart = items.find((item) => item.key === 'insert-chart')!;
    expect(chart.disabled).toBe(false);
    expect(chart.children!.map((item) => item.disabled)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true
    ]);
    chart.children![4]!.onClick!();
    chart.children![5]!.onClick!();
    expect(insertChart).not.toHaveBeenCalled();
    for (const item of chart.children!.slice(0, 4)) item.onClick!();
    expect(insertChart.mock.calls).toEqual([
      ['column', false],
      ['bar', false],
      ['line', false],
      ['area', false]
    ]);
  }
);

it('inserts rows above and below the selection when a handler is supplied', () => {
  const insertRows = vi.fn();
  const items = officeSheetInsertItems('A2:C4', false, undefined, undefined, insertRows) as Array<{
    key?: string;
    children?: Item[];
  }>;
  const rows = items.find((item) => item.key === 'insert-rows')!;
  expect(rows.children!.map((item) => String(item.label))).toEqual([
    '在上方插入3行',
    '在下方插入3行',
    '在左侧插入3列',
    '在右侧插入3列'
  ]);
  // The two row entries are live; the two column entries stay pending.
  expect(rows.children![0]!.disabled).toBeUndefined();
  expect(rows.children![1]!.disabled).toBeUndefined();
  expect(rows.children![2]!.disabled).toBe(true);
  expect(rows.children![3]!.disabled).toBe(true);
  rows.children![0]!.onClick!();
  expect(insertRows).toHaveBeenLastCalledWith({ at: 2, count: 3 });
  rows.children![1]!.onClick!();
  expect(insertRows).toHaveBeenLastCalledWith({ at: 5, count: 3 });
});

it('keeps every insert row and column entry pending without a handler', () => {
  const items = officeSheetInsertItems('A2:C4') as Array<{ key?: string; children?: Item[] }>;
  const rows = items.find((item) => item.key === 'insert-rows')!;
  expect(rows.children!.every((item) => item.disabled === true)).toBe(true);
  expect(rows.children!.every((item) => item.onClick === undefined)).toBe(true);
});

it('inserts columns left and right of the selection when a handler is supplied', () => {
  const insertColumns = vi.fn();
  const items = officeSheetInsertItems(
    'A2:C4',
    false,
    undefined,
    undefined,
    undefined,
    insertColumns
  ) as Array<{ key?: string; children?: Item[] }>;
  const rows = items.find((item) => item.key === 'insert-rows')!;
  // The two column entries are live; the two row entries stay pending.
  expect(rows.children![0]!.disabled).toBe(true);
  expect(rows.children![1]!.disabled).toBe(true);
  expect(rows.children![2]!.disabled).toBeUndefined();
  expect(rows.children![3]!.disabled).toBeUndefined();
  rows.children![2]!.onClick!();
  expect(insertColumns).toHaveBeenLastCalledWith({ at: 1, count: 3 });
  rows.children![3]!.onClick!();
  expect(insertColumns).toHaveBeenLastCalledWith({ at: 4, count: 3 });
});

it('edits the active cell link through the insert menu', () => {
  const edit = vi.fn();
  const items = officeSheetInsertItems('A1:B3', false, undefined, undefined, undefined, undefined, {
    edit,
    cell: 'B2'
  }) as Array<Item & { key?: string }>;
  const link = items.find((item) => item.key === 'insert-link')!;
  expect(String(link.label)).toBe('链接');
  link.onClick!();
  expect(edit).toHaveBeenLastCalledWith('B2');
});

it('labels the link entry as 编辑链接 when the cell already has one', () => {
  const items = officeSheetInsertItems('A1:B3', false, undefined, undefined, undefined, undefined, {
    edit: vi.fn(),
    cell: 'A1',
    current: 'https://example.com'
  }) as Array<Item & { key?: string }>;
  const link = items.find((item) => item.key === 'insert-link')!;
  expect(String(link.label)).toBe('编辑链接');
});

it('keeps the link entry pending without a cell handler', () => {
  const items = officeSheetInsertItems('A1:B3') as Array<{
    key?: string;
    disabled?: boolean;
    children?: unknown;
  }>;
  const link = items.find((item) => item.key === 'insert-object:2')!;
  expect(link.disabled).toBe(true);
  expect(link.children).toBeUndefined();
});

it('deletes the selected rows and columns when handlers are supplied', () => {
  const deleteRows = vi.fn();
  const deleteColumns = vi.fn();
  const items = officeSheetDeleteItems('A2:C4', deleteRows, deleteColumns) as Item[];
  expect(items.map((item) => String(item.label))).toEqual(['删除3行', '删除3列']);
  expect(items[0]!.disabled).toBeUndefined();
  expect(items[1]!.disabled).toBeUndefined();
  items[0]!.onClick!();
  expect(deleteRows).toHaveBeenLastCalledWith({ at: 2, count: 3 });
  items[1]!.onClick!();
  expect(deleteColumns).toHaveBeenLastCalledWith({ at: 1, count: 3 });
});

it('keeps the delete entries pending without handlers', () => {
  const items = officeSheetDeleteItems('A2:C4') as Item[];
  expect(items.every((item) => item.disabled === true)).toBe(true);
  expect(items.every((item) => item.onClick === undefined)).toBe(true);
});
it('toggles the selected rows through the view submenu', () => {
  const onToggle = vi.fn();
  const onShowAll = vi.fn();
  const view = officeSheetViewItems(
    'A2:C4',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    {
      hidden: false,
      onToggle,
      onShowAll
    }
  ) as Array<Item & { key?: string; label?: unknown }>;
  const hide = view.find((item) => item.key === 'view-hide-rows')!;
  expect(String(hide.label)).toBe('隐藏行');
  expect(hide.disabled).not.toBe(true);
  hide.onClick!();
  expect(onToggle).toHaveBeenCalled();
  const show = view.find((item) => item.key === 'view-show-rows')!;
  show.onClick!();
  expect(onShowAll).toHaveBeenCalled();
});

it('labels the row entry as 显示行 once every selected row is hidden', () => {
  const view = officeSheetViewItems(
    'A2:C4',
    vi.fn(),
    false,
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    {
      hidden: true,
      onToggle: vi.fn()
    }
  ) as Array<Item & { key?: string; label?: unknown }>;
  expect(String(view.find((item) => item.key === 'view-hide-rows')!.label)).toBe('显示行');
});

it('detects when every row of a range is hidden', () => {
  expect(officeSheetRowsHidden('A2:C4', [2, 3, 4])).toBe(true);
  expect(officeSheetRowsHidden('A2:C4', [2, 3])).toBe(false);
  expect(officeSheetRowsHidden('A2:C4', [])).toBe(false);
  expect(officeSheetRowsHidden('A2:A2', [2])).toBe(true);
});

it('groups and ungroups the selected rows and columns when an outline runner is wired', () => {
  const run = vi.fn();
  const items = officeSheetQuickDataItems('B2:C5', undefined, {
    run,
    disabled: false
  }) as Array<Item & { key?: string; label?: unknown }>;
  const byKey = (key: string) => items.find((item) => item.key === key)!;
  expect(String(byKey('quick-data:group-columns').label)).toBe('将 [B - C] 列分为一组');
  expect(String(byKey('quick-data:group-rows').label)).toBe('将 [2 - 5] 行分为一组');
  byKey('quick-data:group-columns').onClick!();
  expect(run).toHaveBeenLastCalledWith('column', 1);
  byKey('quick-data:ungroup-columns').onClick!();
  expect(run).toHaveBeenLastCalledWith('column', 0);
  byKey('quick-data:group-rows').onClick!();
  expect(run).toHaveBeenLastCalledWith('row', 1);
  byKey('quick-data:ungroup-rows').onClick!();
  expect(run).toHaveBeenLastCalledWith('row', 0);
});

it('keeps the grouping entries as pending placeholders without a runner', () => {
  const items = officeSheetQuickDataItems('B2:C5') as Array<Item & { key?: string }>;
  const group = items.find((item) => item.key === 'quick-data:group-rows')!;
  expect(group.disabled).toBe(true);
  expect(group.onClick).toBeUndefined();
});

it('wires the validation and conditional-format entries when their runners are bound', () => {
  const validation = vi.fn();
  const conditionalFormat = vi.fn();
  const wired = officeSheetQuickDataItems('B2:C5', undefined, undefined, {
    validation,
    conditionalFormat
  }) as Array<Item & { key?: string; label?: unknown }>;
  const byKey = (key: string) => wired.find((item) => item.key === key)!;
  expect(String(byKey('quick-data:validation').label)).toBe('数据验证');
  expect(byKey('quick-data:validation').disabled).toBeUndefined();
  byKey('quick-data:validation').onClick!();
  expect(validation).toHaveBeenCalledTimes(1);
  expect(String(byKey('quick-data:conditional-format').label)).toBe('条件格式');
  byKey('quick-data:conditional-format').onClick!();
  expect(conditionalFormat).toHaveBeenCalledTimes(1);

  const pending = officeSheetQuickDataItems('B2:C5') as Array<Item & { key?: string }>;
  expect(pending.find((item) => item.key === 'quick-data:validation')!.disabled).toBe(true);
  expect(pending.find((item) => item.key === 'quick-data:conditional-format')!.disabled).toBe(true);
});

it('states why a real command cannot run instead of calling it unbuilt', () => {
  const insertChart = vi.fn();
  const items = officeSheetInsertItems('A1:A3', false, insertChart) as Array<
    Item & { key?: string; title?: string }
  >;
  const chart = items.find((item) => item.key === 'insert-chart')!;
  expect(chart.disabled).toBe(true);
  expect(chart.title).toBe('图表 · 请先选择至少两行两列的单元格区域');

  const [validation] = officeSheetQuickDataItems('A1', undefined, undefined, {
    validation: vi.fn(),
    conditionalFormat: vi.fn()
  }) as Array<Item & { title?: string }>;
  expect(validation!.disabled).toBeUndefined();
  expect(validation!.title).toBeUndefined();

  const unselected = officeSheetQuickDataItems('not-a-range', undefined, undefined, {
    validation: vi.fn(),
    conditionalFormat: vi.fn()
  }) as Array<Item & { title?: string }>;
  expect(unselected[0]!.disabled).toBe(true);
  expect(unselected[0]!.title).toBe('数据验证 · 请先选择单元格');
  expect(unselected[1]!.title).toBe('条件格式 · 请先选择单元格');
});

it('marks the data-label toggle on its label because the menu has no checked state', () => {
  const onToggleShowValues = vi.fn();
  const chartOf = (showValues: boolean) =>
    (
      officeSheetInsertItems('A1:B3', false, vi.fn(), {
        showValues,
        onToggleShowValues
      }) as Array<{ key?: string; children?: Array<Item & { type?: string; key?: string }> }>
    ).find((item) => item.key === 'insert-chart')!;
  const off = chartOf(false).children!.find((item) => item.key === 'insert-chart:labels')!;
  expect(String(off.label)).toBe('显示数据标签');
  expect(off.type).toBeUndefined();
  off.onClick!();
  expect(onToggleShowValues).toHaveBeenLastCalledWith(true);
  const on = chartOf(true).children!.find((item) => item.key === 'insert-chart:labels')!;
  expect(String(on.label)).toBe('✓ 显示数据标签');
});
it('keeps 名称管理 pending without a handler and live with one', () => {
  const pending = officeSheetFormulaItems(vi.fn(), false) as Array<
    Item & { key?: string; onClick?: () => void }
  >;
  const pendingEntry = pending.find((item) => item.key === 'formula-tools:name-manager')!;
  expect(pendingEntry.disabled).toBe(true);
  expect(pendingEntry.onClick).toBeUndefined();

  const open = vi.fn();
  const live = officeSheetFormulaItems(vi.fn(), false, { open, disabled: false }) as Array<
    Item & { key?: string }
  >;
  const liveEntry = live.find((item) => item.key === 'formula-tools:name-manager')!;
  expect(liveEntry.disabled).toBe(false);
  liveEntry.onClick!();
  expect(open).toHaveBeenCalledTimes(1);

  const locked = officeSheetFormulaItems(vi.fn(), false, {
    open: vi.fn(),
    disabled: true
  }) as Array<Item & { key?: string }>;
  expect(locked.find((item) => item.key === 'formula-tools:name-manager')!.disabled).toBe(true);
});

it('keeps 计算选项 pending without a setter and live with one', () => {
  const pendingItemsList = officeSheetFormulaItems(vi.fn(), false) as Array<
    Item & { key?: string; onClick?: () => void; children?: unknown }
  >;
  const pendingEntry = pendingItemsList.find((item) => item.key === 'formula-tools:calc-mode')!;
  expect(pendingEntry.disabled).toBe(true);
  expect(pendingEntry.onClick).toBeUndefined();

  const set = vi.fn();
  const live = officeSheetFormulaItems(vi.fn(), false, undefined, {
    current: 'manual',
    set,
    disabled: false
  }) as Array<Item & { key?: string; children?: Array<Item & { key?: string }> }>;
  const liveEntry = live.find((item) => item.key === 'formula-tools:calc-mode')!;
  expect(liveEntry.disabled).toBe(false);
  const auto = liveEntry.children!.find((item) => item.key === 'formula-tools:calc-mode:auto')!;
  const manual = liveEntry.children!.find((item) => item.key === 'formula-tools:calc-mode:manual')!;
  expect(String(manual.label)).toBe('✓ 手动计算');
  expect(String(auto.label)).toBe('自动计算');
  auto.onClick!();
  expect(set).toHaveBeenLastCalledWith('auto');
  manual.onClick!();
  expect(set).toHaveBeenLastCalledWith('manual');

  const locked = officeSheetFormulaItems(vi.fn(), false, undefined, {
    current: 'auto',
    set: vi.fn(),
    disabled: true
  }) as Array<Item & { key?: string }>;
  expect(locked.find((item) => item.key === 'formula-tools:calc-mode')!.disabled).toBe(true);
});

it('inserts cells right or down with a handler and stays pending without one', () => {
  const insertCells = vi.fn();
  const live = officeSheetInsertItems(
    'B2:C4',
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    insertCells
  ) as Array<{ key?: string; children?: Item[] }>;
  const cells = live.find((item) => item.key === 'insert-cells')!;
  expect(cells.children!.map((item) => String(item.label))).toEqual([
    '插入单元格，现有单元格右移',
    '插入单元格，现有单元格下移'
  ]);
  expect(cells.children!.every((item) => item.disabled === false)).toBe(true);
  cells.children![0]!.onClick!();
  expect(insertCells).toHaveBeenLastCalledWith('right');
  cells.children![1]!.onClick!();
  expect(insertCells).toHaveBeenLastCalledWith('down');

  const pending = officeSheetInsertItems('B2:C4') as Array<{ key?: string; children?: Item[] }>;
  const pendingCells = pending.find((item) => item.key === 'insert-cells')!;
  expect(pendingCells.children!.every((item) => item.disabled === true)).toBe(true);
  expect(pendingCells.children!.every((item) => item.onClick === undefined)).toBe(true);
});

it('keeps 快速创建 pending without a handler and live with one', () => {
  const pending = officeSheetFormulaItems(vi.fn(), false) as Array<
    Item & { key?: string; onClick?: () => void }
  >;
  const pendingEntry = pending.find((item) => item.key === 'formula-tools:quick-create')!;
  expect(pendingEntry.disabled).toBe(true);
  expect(pendingEntry.onClick).toBeUndefined();

  const open = vi.fn();
  const live = officeSheetFormulaItems(vi.fn(), false, undefined, undefined, {
    open,
    disabled: false
  }) as Array<Item & { key?: string }>;
  const liveEntry = live.find((item) => item.key === 'formula-tools:quick-create')!;
  expect(liveEntry.disabled).toBe(false);
  liveEntry.onClick!();
  expect(open).toHaveBeenCalledTimes(1);

  const locked = officeSheetFormulaItems(vi.fn(), false, undefined, undefined, {
    open: vi.fn(),
    disabled: true
  }) as Array<Item & { key?: string }>;
  expect(locked.find((item) => item.key === 'formula-tools:quick-create')!.disabled).toBe(true);
});

it('offers 函数库 instead of the pending categories when a handler is supplied', () => {
  const pending = officeSheetFormulaItems(vi.fn(), false) as Array<Item & { key?: string }>;
  // Without a handler the categories stay separate placeholders.
  expect(pending.some((item) => item.key === 'formula-category:0')).toBe(true);
  expect(pending.some((item) => item.key === 'formula-category:library')).toBe(false);

  const open = vi.fn();
  const live = officeSheetFormulaItems(vi.fn(), false, undefined, undefined, undefined, {
    open,
    disabled: false
  }) as Array<Item & { key?: string; onClick?: () => void }>;
  const entry = live.find((item) => item.key === 'formula-category:library')!;
  expect(entry.disabled).toBe(false);
  expect(String(entry.label)).toBe('函数库…');
  entry.onClick!();
  expect(open).toHaveBeenCalledTimes(1);

  const locked = officeSheetFormulaItems(vi.fn(), false, undefined, undefined, undefined, {
    open: vi.fn(),
    disabled: true
  }) as Array<Item & { key?: string }>;
  expect(locked.find((item) => item.key === 'formula-category:library')!.disabled).toBe(true);
});
