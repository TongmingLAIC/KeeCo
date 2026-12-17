import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { MenuProps } from '@keeco/components/basic/types';
import {
  sheetColumnName,
  sheetDelimiters,
  sheetRange,
  type SheetDelimiter
} from './officeSheetEditing';

type Items = NonNullable<MenuProps['items']>;
/** Shift tall nested menus into the viewport instead of only flipping their anchor. */
export const officeSheetMenuLayout: Pick<MenuProps, 'rootClassName' | 'builtinPlacements'> = {
  rootClassName: 'office-sheet-command-menu',
  builtinPlacements: {
    rightTop: { points: ['tl', 'tr'], overflow: { adjustX: true, adjustY: true, shiftY: true } },
    leftTop: { points: ['tr', 'tl'], overflow: { adjustX: true, adjustY: true, shiftY: true } }
  }
};

/** An entry the sheet editor has no command for yet; the title says so, so a
 *  greyed row never reads as a permission or selection problem. */
const pending = (key: string, label: string) => ({
  key,
  get label() {
    return interfaceCopy(label);
  },
  disabled: true,
  get title() {
    return interfaceCopy('{{v0}} · 此功能暂未接入', { v0: interfaceCopy(label) });
  }
});
/** A real command that cannot run right now, with the reason it cannot run. */
const unavailable = (key: string, label: string, reason: string) => ({
  key,
  get label() {
    return interfaceCopy(label);
  },
  disabled: true,
  get title() {
    return interfaceCopy('{{v0}} · {{v1}}', {
      v0: interfaceCopy(label),
      v1: interfaceCopy(reason)
    });
  }
});
const pendingItems = (prefix: string, labels: string[]): Items =>
  labels.map((label, index) => pending(`${prefix}:${index}`, label));

export type SheetChartType = 'column' | 'bar' | 'line' | 'area' | 'pie' | 'doughnut';
const chartTypes: Array<[SheetChartType, string]> = [
  ['column', '柱形图'],
  ['bar', '条形图'],
  ['line', '折线图'],
  ['area', '面积图'],
  ['pie', '饼图'],
  ['doughnut', '圆环图']
];
/** Pie and doughnut are single-series: one category column plus one value column. */
const radialChart = (type: SheetChartType) => type === 'pie' || type === 'doughnut';

/** Labels and order were observed in the WorkBuddy sheet editor; no new write commands. */
export function officeSheetInsertItems(
  range: string,
  quick = false,
  insertChart?: (chartType: SheetChartType, showValues: boolean) => void,
  chartOptions?: { showValues: boolean; onToggleShowValues: (next: boolean) => void },
  insertRows?: (edit: { at: number; count: number }) => void,
  insertColumns?: (edit: { at: number; count: number }) => void,
  link?: { edit: (cell: string) => void; cell?: string; current?: string },
  insertCells?: (shift: 'right' | 'down') => void
): Items {
  const selected = sheetRange(range);
  const rows = selected ? selected.bottom - selected.top + 1 : 1;
  const columns = selected ? selected.right - selected.left + 1 : 1;
  const showValues = chartOptions?.showValues ?? false;
  const chartDisabled = !selected || rows < 2 || columns < 2;
  const chartItem = insertChart
    ? {
        key: 'insert-chart',
        label: interfaceCopy('图表'),
        disabled: chartDisabled,
        ...(chartDisabled
          ? { title: interfaceCopy('图表 · 请先选择至少两行两列的单元格区域') }
          : {}),
        children: [
          ...(chartOptions
            ? [
                {
                  // The menu item has no checked state of its own, so the state
                  // rides on the label as the other toggles in these menus do.
                  key: 'insert-chart:labels',
                  label: (showValues ? '✓ ' : '') + interfaceCopy('显示数据标签'),
                  onClick: () => chartOptions.onToggleShowValues(!showValues)
                },
                { key: 'insert-chart:divider', type: 'divider' as const }
              ]
            : []),
          ...chartTypes.map(([type, label]) => ({
            key: `insert-chart:${type}`,
            label: interfaceCopy(label),
            disabled: chartDisabled || (radialChart(type) && columns !== 2),
            ...(radialChart(type) && selected && columns !== 2
              ? { title: interfaceCopy('{{v0}}需要一列分类和一列数值', { v0: label }) }
              : {}),
            onClick: () => {
              if (!chartDisabled && (!radialChart(type) || columns === 2))
                insertChart(type, showValues);
            }
          }))
        ]
      }
    : pending('insert-chart', interfaceCopy('图表'));
  const aboveLabel = interfaceCopy('在上方插入{{v0}}行', { v0: rows });
  const belowLabel = interfaceCopy('在下方插入{{v0}}行', { v0: rows });
  const leftLabel = interfaceCopy('在左侧插入{{v0}}列', { v0: columns });
  const rightLabel = interfaceCopy('在右侧插入{{v0}}列', { v0: columns });
  // Each entry goes live only when its handler and a selection are present; the
  // rest stay pending.
  const rowChildren: Items = [
    insertRows && selected
      ? {
          key: 'insert-rows:0',
          label: aboveLabel,
          onClick: () => insertRows({ at: selected.top, count: rows })
        }
      : pending('insert-rows:0', aboveLabel),
    insertRows && selected
      ? {
          key: 'insert-rows:1',
          label: belowLabel,
          onClick: () => insertRows({ at: selected.bottom + 1, count: rows })
        }
      : pending('insert-rows:1', belowLabel),
    insertColumns && selected
      ? {
          key: 'insert-columns:0',
          label: leftLabel,
          onClick: () => insertColumns({ at: selected.left, count: columns })
        }
      : pending('insert-columns:0', leftLabel),
    insertColumns && selected
      ? {
          key: 'insert-columns:1',
          label: rightLabel,
          onClick: () => insertColumns({ at: selected.right + 1, count: columns })
        }
      : pending('insert-columns:1', rightLabel)
  ];
  const rowItems = {
    key: 'insert-rows',
    label: quick ? interfaceCopy('行列') : interfaceCopy('插入行列'),
    children: rowChildren
  };
  const cellShifts: Items = insertCells
    ? [
        {
          key: 'insert-cells:right',
          label: interfaceCopy('插入单元格，现有单元格右移'),
          disabled: !selected,
          onClick: () => selected && insertCells('right')
        },
        {
          key: 'insert-cells:down',
          label: interfaceCopy('插入单元格，现有单元格下移'),
          disabled: !selected,
          onClick: () => selected && insertCells('down')
        }
      ]
    : pendingItems('insert-cells', [
        interfaceCopy('插入单元格，现有单元格右移'),
        interfaceCopy('插入单元格，现有单元格下移')
      ]);
  const cells = {
    key: 'insert-cells',
    label: interfaceCopy('单元格'),
    children: cellShifts
  };
  const linkItem = link?.cell
    ? {
        key: 'insert-link',
        label: interfaceCopy(link.current ? '编辑链接' : '链接'),
        onClick: () => link.edit(link.cell!)
      }
    : pending('insert-object:2', interfaceCopy('链接'));
  const objects = [
    chartItem,
    ...pendingItems('insert-object', [interfaceCopy('迷你图'), interfaceCopy('形状')]),
    linkItem
  ];
  const pivot = pending('insert-pivot', interfaceCopy('数据透视表'));
  if (quick)
    return [
      {
        key: 'insert-image',
        label: interfaceCopy('图片'),
        children: [pending('insert-floating-image', interfaceCopy('浮动图片'))]
      },
      ...objects,
      pivot,
      pending('insert-slicer', interfaceCopy('创建切片器')),
      { type: 'divider' },
      rowItems,
      cells
    ];
  return [
    pivot,
    rowItems,
    cells,
    ...objects,
    pending('insert-floating-image', interfaceCopy('浮动图片'))
  ];
}

/** Delete the selected rows/columns. Each entry goes live only when its handler
 *  and a selection are present; the rest stay pending. */
export function officeSheetDeleteItems(
  range: string,
  deleteRows?: (edit: { at: number; count: number }) => void,
  deleteColumns?: (edit: { at: number; count: number }) => void
): Items {
  const selected = sheetRange(range);
  const rows = selected ? selected.bottom - selected.top + 1 : 1;
  const columns = selected ? selected.right - selected.left + 1 : 1;
  const rowsLabel = interfaceCopy('删除{{v0}}行', { v0: rows });
  const columnsLabel = interfaceCopy('删除{{v0}}列', { v0: columns });
  return [
    deleteRows && selected
      ? {
          key: 'delete-rows',
          label: rowsLabel,
          onClick: () => deleteRows({ at: selected.top, count: rows })
        }
      : pending('delete-rows', rowsLabel),
    deleteColumns && selected
      ? {
          key: 'delete-columns',
          label: columnsLabel,
          onClick: () => deleteColumns({ at: selected.left, count: columns })
        }
      : pending('delete-columns', columnsLabel)
  ];
}

/** Built-in Excel table styles the engine accepts without a workbook definition. */
export const SHEET_TABLE_STYLES = [
  'TableStyleMedium2',
  'TableStyleMedium4',
  'TableStyleMedium9',
  'TableStyleMedium11',
  'TableStyleLight1',
  'TableStyleDark1'
] as const;

const commonFunctions = [
  ['SUM', '求和'],
  ['AVERAGE', '平均值'],
  ['COUNT', '计数值'],
  ['MAX', '最大值'],
  ['MIN', '最小值']
] as const;

/** Writing a formula needs a target cell and the current selection; the rest stay roadmap entries. */
export function officeSheetCommonFunctionItems(
  insert?: (functionName: string) => void,
  disabled = false
): Items {
  const functions = commonFunctions.map(([name, label]) => {
    const text = interfaceCopy('{{v0}} {{v1}}', { v0: name, v1: interfaceCopy(label) });
    return insert
      ? {
          key: `formula-common:${name}`,
          label: text,
          disabled,
          get title() {
            return disabled ? interfaceCopy('{{v0}} · 请先选择单元格', { v0: text }) : text;
          },
          onClick: () => insert(name)
        }
      : pending(`formula-common:${name}`, text);
  });
  return [
    ...functions,
    ...pendingItems('formula-common', ['ID 身份证', 'LOOKUP', 'INT', 'ISNA', '更多函数'])
  ];
}

export function officeSheetFormulaItems(
  insert?: (functionName: string) => void,
  disabled = false,
  nameManager?: { open: () => void; disabled: boolean },
  calcMode?: {
    current: 'auto' | 'manual';
    set: (mode: 'auto' | 'manual') => void;
    disabled: boolean;
  },
  quickName?: { open: () => void; disabled: boolean },
  functionLibrary?: { open: () => void; disabled: boolean }
): Items {
  return [
    {
      key: 'formula-common',
      get label() {
        return interfaceCopy('常用函数');
      },
      children: officeSheetCommonFunctionItems(insert, disabled)
    },
    ...(functionLibrary
      ? [
          {
            key: 'formula-category:library',
            label: interfaceCopy('函数库…'),
            disabled: functionLibrary.disabled,
            onClick: functionLibrary.open
          }
        ]
      : pendingItems('formula-category', [
          '财务',
          '日期与时间',
          '数学与三角函数',
          '统计',
          '查找与引用',
          '文本',
          '逻辑',
          '信息',
          '工程',
          '数据库',
          '兼容性',
          '特色函数'
        ])),
    { type: 'divider' },
    nameManager
      ? {
          key: 'formula-tools:name-manager',
          label: interfaceCopy('名称管理'),
          disabled: nameManager.disabled,
          onClick: nameManager.open
        }
      : pending('formula-tools:name-manager', interfaceCopy('名称管理')),
    quickName
      ? {
          key: 'formula-tools:quick-create',
          label: interfaceCopy('快速创建'),
          disabled: quickName.disabled,
          onClick: quickName.open
        }
      : pending('formula-tools:quick-create', interfaceCopy('快速创建')),
    calcMode
      ? {
          key: 'formula-tools:calc-mode',
          label: interfaceCopy('计算选项'),
          disabled: calcMode.disabled,
          children: [
            {
              key: 'formula-tools:calc-mode:auto',
              label: `${calcMode.current === 'auto' ? '✓ ' : ''}${interfaceCopy('自动计算')}`,
              disabled: calcMode.disabled,
              onClick: () => calcMode.set('auto')
            },
            {
              key: 'formula-tools:calc-mode:manual',
              label: `${calcMode.current === 'manual' ? '✓ ' : ''}${interfaceCopy('手动计算')}`,
              disabled: calcMode.disabled,
              onClick: () => calcMode.set('manual')
            }
          ]
        }
      : pending('formula-tools:calc-mode', interfaceCopy('计算选项'))
  ];
}

export function officeSheetFreezeItems(
  activeCell: string,
  freeze?: (frozenRows: number, frozenColumns: number) => void,
  disabled = false
): Items {
  const cell = sheetRange(activeCell);
  const atCell = cell
    ? interfaceCopy('冻结至第{{v0}}行{{v1}}列', { v0: cell.top, v1: sheetColumnName(cell.left) })
    : interfaceCopy('冻结至当前单元格');
  const current = cell ?? { top: 1, left: 1 };
  const options: { label: string; rows: number; columns: number }[] = [
    { label: interfaceCopy('冻结首行'), rows: 1, columns: 0 },
    { label: interfaceCopy('冻结首列'), rows: 0, columns: 1 },
    // Excel/WPS freeze the rows above and the columns left of the active cell;
    // the cell itself becomes the first scrollable one (patchFrozenPanes derives
    // topLeftCell from rows+1/columns+1), so pass one less than the cell address.
    {
      label: atCell,
      rows: Math.max(0, current.top - 1),
      columns: Math.max(0, current.left - 1)
    },
    { label: interfaceCopy('取消冻结'), rows: 0, columns: 0 }
  ];
  if (!freeze)
    return pendingItems(
      'view-freeze',
      options.map((item) => item.label)
    );
  return options.map((item, index) => ({
    key: `view-freeze:${index}`,
    label: item.label,
    disabled,
    get title() {
      return disabled
        ? interfaceCopy('{{v0}} · 请先打开可编辑表格', { v0: item.label })
        : item.label;
    },
    onClick: () => freeze(item.rows, item.columns)
  }));
}

export function officeSheetQuickDataItems(
  range: string,
  split?: { run: (delimiter: SheetDelimiter) => void; disabled: boolean },
  outline?: {
    /** Group or ungroup the selected rows/columns at this outline level (0 clears). */
    run: (kind: 'row' | 'column', level: number) => void;
    disabled: boolean;
  },
  data?: { validation?: () => void; conditionalFormat?: () => void }
): Items {
  const selected = sheetRange(range);
  const columns = selected
    ? `${sheetColumnName(selected.left)} - ${sheetColumnName(selected.right)}`
    : '';
  const rows = selected ? `${selected.top} - ${selected.bottom}` : '';
  const splitEntry = split
    ? {
        key: 'quick-data:split',
        label: interfaceCopy('分列'),
        disabled: split.disabled,
        children: sheetDelimiters.map(([kind, label]) => ({
          key: `quick-data:split:${kind}`,
          label: interfaceCopy('按{{v0}}分列', { v0: interfaceCopy(label) }),
          disabled: split.disabled,
          onClick: () => split.run(kind)
        }))
      }
    : pending('quick-data:split', interfaceCopy('分列'));
  const groupEntry = (
    key: string,
    label: string,
    kind: 'row' | 'column',
    level: number
  ): Items[number] =>
    outline
      ? {
          key,
          label,
          disabled: outline.disabled,
          onClick: () => outline.run(kind, level)
        }
      : pending(key, label);
  return [
    data?.validation
      ? selected
        ? {
            key: 'quick-data:validation',
            label: interfaceCopy('数据验证'),
            onClick: data.validation
          }
        : unavailable('quick-data:validation', '数据验证', '请先选择单元格')
      : pending('quick-data:validation', interfaceCopy('数据验证')),
    data?.conditionalFormat
      ? selected
        ? {
            key: 'quick-data:conditional-format',
            label: interfaceCopy('条件格式'),
            onClick: data.conditionalFormat
          }
        : unavailable('quick-data:conditional-format', '条件格式', '请先选择单元格')
      : pending('quick-data:conditional-format', interfaceCopy('条件格式')),
    splitEntry,
    groupEntry(
      'quick-data:group-columns',
      interfaceCopy('将 [{{v0}}] 列分为一组', { v0: columns }),
      'column',
      1
    ),
    groupEntry(
      'quick-data:ungroup-columns',
      interfaceCopy('取消 [{{v0}}] 列分组', { v0: columns }),
      'column',
      0
    ),
    groupEntry(
      'quick-data:group-rows',
      interfaceCopy('将 [{{v0}}] 行分为一组', { v0: rows }),
      'row',
      1
    ),
    groupEntry(
      'quick-data:ungroup-rows',
      interfaceCopy('取消 [{{v0}}] 行分组', { v0: rows }),
      'row',
      0
    )
  ];
}

export type SheetResizeKind =
  'row' | 'column' | 'defaultWidth' | 'autoWidth' | 'autoHeight' | 'autoBoth';
export type SheetResizeDisabled = boolean | ((kind: SheetResizeKind) => boolean);

export function sheetResizeDisabled(
  kind: SheetResizeKind,
  selected: boolean,
  locked: boolean,
  commands: readonly string[]
): boolean {
  if (locked || !selected) return true;
  if (kind === 'row' || kind === 'autoHeight') return !commands.includes('setRowHeight');
  if (kind === 'autoBoth')
    return !commands.includes('setRowHeight') || !commands.includes('setColumnWidth');
  return !commands.includes('setColumnWidth');
}

export function officeSheetSizeItems(
  resize?: (kind: SheetResizeKind) => void,
  disabled: SheetResizeDisabled = false
): Items {
  const isDisabled = (kind: SheetResizeKind) =>
    typeof disabled === 'function' ? disabled(kind) : disabled;
  const real = (key: string, label: string, kind: SheetResizeKind) =>
    resize
      ? {
          key,
          label,
          disabled: isDisabled(kind),
          title: label,
          onClick: () => resize(kind)
        }
      : pending(key, label);
  return [
    real('view-size:row', interfaceCopy('行高（自定义）'), 'row'),
    real('view-size:auto-row', interfaceCopy('自动设置行高'), 'autoHeight'),
    real('view-size:column', interfaceCopy('列宽设为…'), 'column'),
    real('view-size:default-width', interfaceCopy('恢复默认列宽'), 'defaultWidth'),
    real('view-size:auto-column', interfaceCopy('自动设置列宽'), 'autoWidth'),
    real('view-size:auto-both', interfaceCopy('自动调整行高与列宽'), 'autoBoth')
  ];
}

/** Map stored margins back to the preset the menu shows as active, or
 *  undefined when they match none of the three (a custom set). */
export function sheetPageMarginPreset(margins: {
  left: number;
  right: number;
  top: number;
  bottom: number;
}): 'normal' | 'narrow' | 'wide' | undefined {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.001;
  if (
    near(margins.left, 0.7) &&
    near(margins.right, 0.7) &&
    near(margins.top, 0.75) &&
    near(margins.bottom, 0.75)
  )
    return 'normal';
  if (
    near(margins.left, 0.25) &&
    near(margins.right, 0.25) &&
    near(margins.top, 0.75) &&
    near(margins.bottom, 0.75)
  )
    return 'narrow';
  if (
    near(margins.left, 1) &&
    near(margins.right, 1) &&
    near(margins.top, 1) &&
    near(margins.bottom, 1)
  )
    return 'wide';
  return undefined;
}

export function officeSheetZoomItems(onZoom?: (zoom: number) => void, current?: number): Items {
  return [25, 50, 75, 100, 125, 150, 200, 300, 400].map((value) => ({
    key: `view-zoom:${value}`,
    label: current === value ? `${value}% ✓` : `${value}%`,
    disabled: !onZoom,
    ...(onZoom ? { onClick: () => onZoom(value) } : {})
  }));
}

/** True when every row in the selected range is already hidden. */
export function officeSheetRowsHidden(range: string, hiddenRows: number[] = []): boolean {
  const selected = sheetRange(range);
  if (!selected || hiddenRows.length === 0) return false;
  const hidden = new Set(hiddenRows);
  for (let row = selected.top; row <= selected.bottom; row += 1) if (!hidden.has(row)) return false;
  return true;
}

/** True when every column in the selected range is already hidden. */
export function officeSheetRangeHidden(range: string, hiddenColumns: string[] = []): boolean {
  const selected = sheetRange(range);
  if (!selected || hiddenColumns.length === 0) return false;
  const hidden = new Set(hiddenColumns);
  for (let column = selected.left; column <= selected.right; column += 1)
    if (!hidden.has(sheetColumnName(column))) return false;
  return true;
}

/** Light/dark/system theme entries with a single ✓ on the active mode. The
 *  legacy `dark` boolean is mapped to light/dark when no mode setter is bound,
 *  so older callers keep working while still offering the system entry. */
function buildThemeItems(grid: {
  dark?: boolean;
  onToggleDark?: () => void;
  themeMode?: 'light' | 'dark' | 'system';
  onSetThemeMode?: (mode: 'light' | 'dark' | 'system') => void;
  invert?: boolean;
  onToggleInvert?: () => void;
}): Items {
  const mode = grid.themeMode ?? (grid.dark ? 'dark' : 'light');
  const setMode = (next: 'light' | 'dark' | 'system') => {
    if (grid.onSetThemeMode) {
      if (mode !== next) grid.onSetThemeMode(next);
      return;
    }
    // Without a mode setter, only light/dark are reachable through the toggle.
    if (next === 'system') return;
    const wantDark = next === 'dark';
    if (Boolean(grid.dark) !== wantDark) grid.onToggleDark?.();
  };
  const entry = (key: string, label: string, value: 'light' | 'dark' | 'system') => ({
    key,
    label: (mode === value ? '✓ ' : '') + interfaceCopy(label),
    onClick: () => setMode(value)
  });
  const items: Items = [
    entry('view-theme:light', '浅色模式', 'light'),
    entry('view-theme:dark', '深色模式', 'dark'),
    entry('view-theme:system', '跟随系统', 'system')
  ];
  items.push(
    grid.onToggleInvert
      ? {
          key: 'view-theme:invert',
          label: (grid.invert ? '✓ ' : '') + interfaceCopy('表格智能反色'),
          // Smart invert only matters on dark chrome; `system` resolves to dark
          // at runtime, so keep it enabled whenever a mode can be dark.
          disabled: mode === 'light',
          onClick: () => grid.onToggleInvert!()
        }
      : pending('view-theme:invert', interfaceCopy('表格智能反色'))
  );
  return items;
}

export function officeSheetViewItems(
  activeCell: string,
  freeze?: (frozenRows: number, frozenColumns: number) => void,
  freezeDisabled = false,
  setSelectedRowHeight?: (height: number) => void,
  rowHeightDisabled = true,
  resize?: (kind: SheetResizeKind) => void,
  resizeDisabled: SheetResizeDisabled = false,
  zoom?: { current?: number; onZoom?: (zoom: number) => void },
  grid?: {
    gridlines?: boolean;
    onToggleGridlines?: () => void;
    dark?: boolean;
    onToggleDark?: () => void;
    themeMode?: 'light' | 'dark' | 'system';
    onSetThemeMode?: (mode: 'light' | 'dark' | 'system') => void;
    invert?: boolean;
    onToggleInvert?: () => void;
  },
  hideColumns?: {
    hidden: boolean;
    onToggle: () => void;
    disabled?: boolean;
    onShowAll?: () => void;
  },
  hideRows?: {
    hidden: boolean;
    onToggle: () => void;
    disabled?: boolean;
    onShowAll?: () => void;
  },
  filter?: { enabled: boolean; onToggle: () => void; disabled?: boolean },
  page?: {
    orientation?: 'portrait' | 'landscape';
    onSet?: (orientation: 'portrait' | 'landscape') => void;
    disabled?: boolean;
  },
  paper?: {
    current?: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal';
    onSet?: (paperSize: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal') => void;
    disabled?: boolean;
  },
  margins?: {
    current?: 'normal' | 'narrow' | 'wide';
    onSet?: (preset: 'normal' | 'narrow' | 'wide') => void;
    disabled?: boolean;
  },
  marginHeaderFooter?: {
    header?: number;
    footer?: number;
    onSet?: (change: { header: number; footer: number }) => void;
    disabled?: boolean;
  },
  print?: {
    gridLines?: boolean;
    headings?: boolean;
    horizontalCentered?: boolean;
    verticalCentered?: boolean;
    leftToRight?: boolean;
    onToggle?: (patch: {
      gridLines?: boolean;
      headings?: boolean;
      horizontalCentered?: boolean;
      verticalCentered?: boolean;
      leftToRight?: boolean;
    }) => void;
    disabled?: boolean;
  },
  scale?: {
    current?: number;
    onSet?: (scale: number) => void;
    disabled?: boolean;
  },
  blackWhite?: {
    blackAndWhite?: boolean;
    onToggle?: (blackAndWhite: boolean) => void;
    disabled?: boolean;
  },
  copies?: {
    current?: number;
    onSet?: (copies: number) => void;
    disabled?: boolean;
  },
  draft?: {
    draft?: boolean;
    onToggle?: (draft: boolean) => void;
    disabled?: boolean;
  },
  cellComments?: {
    current?: 'none' | 'asDisplayed' | 'atEnd';
    onSet?: (cellComments: 'none' | 'asDisplayed' | 'atEnd') => void;
    disabled?: boolean;
  },
  errors?: {
    current?: 'displayed' | 'blank' | 'dash';
    onSet?: (errors: 'displayed' | 'blank' | 'dash') => void;
    disabled?: boolean;
  },
  oddEvenHeaders?: {
    differentOddEven?: boolean;
    onToggle?: (differentOddEven: boolean) => void;
    disabled?: boolean;
  },
  pageBreakZoom?: {
    current?: number;
    onSet?: (zoom: number) => void;
    disabled?: boolean;
  },
  pageLayoutZoom?: {
    current?: number;
    onSet?: (zoom: number) => void;
    disabled?: boolean;
  },
  normalZoom?: {
    current?: number;
    onSet?: (zoom: number) => void;
    disabled?: boolean;
  },
  ruler?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  zoomToFit?: {
    fit?: boolean;
    onSet?: (fit: boolean) => void;
    disabled?: boolean;
  },
  whitespace?: {
    hide?: boolean;
    onSet?: (hide: boolean) => void;
    disabled?: boolean;
  },
  viewMode?: {
    current?: 'normal' | 'pageLayout' | 'pageBreakPreview';
    onSet?: (mode: 'normal' | 'pageLayout' | 'pageBreakPreview') => void;
    disabled?: boolean;
  },
  outlineSymbols?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  rightToLeft?: {
    value?: boolean;
    onSet?: (rightToLeft: boolean) => void;
    disabled?: boolean;
  },
  showFormulas?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  sheetHeaders?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  showZeros?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  sheetZoom?: {
    current?: number;
    onSet?: (zoomScale: number) => void;
    disabled?: boolean;
  },
  sheetGridlines?: {
    show?: boolean;
    onSet?: (show: boolean) => void;
    disabled?: boolean;
  },
  firstPageNumber?: {
    current?: number;
    onSet?: (firstPageNumber: number | undefined) => void;
    disabled?: boolean;
  },
  pageOrder?: {
    current?: 'downThenOver' | 'overThenDown';
    onSet?: (order: 'downThenOver' | 'overThenDown') => void;
    disabled?: boolean;
  },
  fit?: {
    current?: { width: number; height: number };
    onSet?: (fit: { width: number; height: number }) => void;
    disabled?: boolean;
  },
  columnBreak?: {
    active: boolean;
    onToggle?: () => void;
    disabled?: boolean;
  },
  rowBreak?: {
    active: boolean;
    onToggle?: () => void;
    disabled?: boolean;
  },
  headerFooter?: {
    current?: { header?: string; footer?: string };
    onSet?: (change: { header?: string; footer?: string }) => void;
    disabled?: boolean;
  },
  firstPageHeader?: {
    differentFirst?: boolean;
    onToggle?: (differentFirst: boolean) => void;
    disabled?: boolean;
  },
  headerScale?: {
    scaleWithDoc?: boolean;
    onToggle?: (scaleWithDoc: boolean) => void;
    disabled?: boolean;
  },
  headerAlign?: {
    alignWithMargins?: boolean;
    onToggle?: (alignWithMargins: boolean) => void;
    disabled?: boolean;
  },
  autoPageBreaks?: {
    value?: boolean;
    onToggle?: (autoPageBreaks: boolean) => void;
    disabled?: boolean;
  },
  zeroHeight?: {
    value?: boolean;
    onToggle?: (zeroHeight: boolean) => void;
    disabled?: boolean;
  },
  outlineSummary?: {
    summaryBelow?: boolean;
    onToggle?: (summaryBelow: boolean) => void;
    disabled?: boolean;
  },
  outlineSummaryRight?: {
    summaryRight?: boolean;
    onToggle?: (summaryRight: boolean) => void;
    disabled?: boolean;
  },
  printTitles?: {
    rows?: string;
    columns?: string;
    onSet?: (titles: { rows?: string; columns?: string }) => void;
    disabled?: boolean;
  },
  printArea?: {
    current?: string;
    onSet?: (range: string) => void;
    onClear?: () => void;
    selection?: string;
    disabled?: boolean;
  }
): Items {
  const gridlines = grid?.gridlines;
  const onToggleGridlines = grid?.onToggleGridlines;
  return [
    {
      key: 'view-freeze',
      label: interfaceCopy('冻结窗格'),
      children: officeSheetFreezeItems(activeCell, freeze, freezeDisabled)
    },
    {
      key: 'view-size',
      label: interfaceCopy('行高列宽'),
      children: [
        {
          key: 'view-size:row-height',
          label: interfaceCopy('行高设为…'),
          disabled: rowHeightDisabled,
          children: [15, 24, 36, 48, 72].map((height) => ({
            key: `view-size:row-height:${height}`,
            label: interfaceCopy('{{v0}} 磅', { v0: height }),
            disabled: rowHeightDisabled,
            onClick: () => setSelectedRowHeight?.(height)
          }))
        },
        ...officeSheetSizeItems(resize, resizeDisabled)
      ]
    },
    {
      key: 'view-hide-columns',
      label: hideColumns?.hidden ? interfaceCopy('显示列') : interfaceCopy('隐藏列'),
      disabled: !hideColumns || hideColumns.disabled === true,
      ...(hideColumns?.disabled
        ? {
            title: interfaceCopy('{{v0}} · 请先选择可编辑表格的列', {
              v0: hideColumns.hidden ? interfaceCopy('显示列') : interfaceCopy('隐藏列')
            })
          }
        : {}),
      onClick: () => hideColumns?.onToggle()
    },
    {
      key: 'view-show-columns',
      label: interfaceCopy('显示此区域的隐藏列'),
      disabled: !hideColumns?.onShowAll,
      ...(hideColumns?.onShowAll
        ? { onClick: hideColumns.onShowAll }
        : { title: interfaceCopy('显示此区域的隐藏列 · 此区域没有隐藏列') })
    },
    {
      key: 'view-hide-rows',
      label: hideRows?.hidden ? interfaceCopy('显示行') : interfaceCopy('隐藏行'),
      disabled: !hideRows || hideRows.disabled === true,
      ...(hideRows?.disabled
        ? {
            title: interfaceCopy('{{v0}} · 请先选择可编辑表格的行', {
              v0: hideRows.hidden ? interfaceCopy('显示行') : interfaceCopy('隐藏行')
            })
          }
        : {}),
      onClick: () => hideRows?.onToggle()
    },
    {
      key: 'view-show-rows',
      label: interfaceCopy('显示此区域的隐藏行'),
      disabled: !hideRows?.onShowAll,
      ...(hideRows?.onShowAll
        ? { onClick: hideRows.onShowAll }
        : { title: interfaceCopy('显示此区域的隐藏行 · 此区域没有隐藏行') })
    },
    {
      key: 'view-zoom',
      label: interfaceCopy('显示比例'),
      children: officeSheetZoomItems(zoom?.onZoom, zoom?.current)
    },
    page?.onSet
      ? {
          key: 'view-orientation',
          label: interfaceCopy('打印方向'),
          disabled: page.disabled ?? false,
          children: (
            [
              ['portrait', '纵向'],
              ['landscape', '横向']
            ] as const
          ).map(([value, label]) => ({
            key: `view-orientation:${value}`,
            label: (page.orientation === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: page.disabled ?? false,
            onClick: () => page.onSet!(value)
          }))
        }
      : pending('view-orientation', interfaceCopy('打印方向')),
    paper?.onSet
      ? {
          key: 'view-paper',
          label: interfaceCopy('纸张大小'),
          disabled: paper.disabled ?? false,
          children: (
            [
              ['A4', 'A4'],
              ['A3', 'A3'],
              ['A5', 'A5'],
              ['Letter', 'Letter'],
              ['Legal', 'Legal']
            ] as const
          ).map(([value, label]) => ({
            key: `view-paper:${value}`,
            label: (paper.current === value ? '✓ ' : '') + label,
            disabled: paper.disabled ?? false,
            onClick: () => paper.onSet!(value)
          }))
        }
      : pending('view-paper', interfaceCopy('纸张大小')),
    margins?.onSet
      ? {
          key: 'view-margins',
          label: interfaceCopy('页边距'),
          disabled: margins.disabled ?? false,
          children: (
            [
              ['normal', '常规'],
              ['narrow', '窄'],
              ['wide', '宽']
            ] as const
          ).map(([value, label]) => ({
            key: `view-margins:${value}`,
            label: (margins.current === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: margins.disabled ?? false,
            onClick: () => margins.onSet!(value)
          }))
        }
      : pending('view-margins', interfaceCopy('页边距')),
    marginHeaderFooter?.onSet
      ? {
          key: 'view-margin-header-footer',
          label: interfaceCopy('页眉页脚边距'),
          disabled: marginHeaderFooter.disabled ?? false,
          children: (
            [
              [0.3, 0.3, '0.3 英寸'],
              [0.5, 0.5, '0.5 英寸'],
              [0.75, 0.75, '0.75 英寸']
            ] as const
          ).map(([header, footer, label]) => ({
            key: `view-margin-header-footer:${header}`,
            label:
              (Math.abs((marginHeaderFooter.header ?? 0.3) - header) < 0.001 &&
              Math.abs((marginHeaderFooter.footer ?? 0.3) - footer) < 0.001
                ? '✓ '
                : '') + interfaceCopy(label),
            disabled: marginHeaderFooter.disabled ?? false,
            onClick: () => marginHeaderFooter.onSet!({ header, footer })
          }))
        }
      : pending('view-margin-header-footer', interfaceCopy('页眉页脚边距')),
    print?.onToggle
      ? {
          key: 'view-print',
          label: interfaceCopy('打印选项'),
          disabled: print.disabled ?? false,
          children: [
            {
              key: 'view-print:gridlines',
              label: (print.gridLines ? '✓ ' : '') + interfaceCopy('打印网格线'),
              disabled: print.disabled ?? false,
              onClick: () => print.onToggle!({ gridLines: !print.gridLines })
            },
            {
              key: 'view-print:headings',
              label: (print.headings ? '✓ ' : '') + interfaceCopy('打印行号和列标'),
              disabled: print.disabled ?? false,
              onClick: () => print.onToggle!({ headings: !print.headings })
            },
            {
              key: 'view-print:hcenter',
              label: (print.horizontalCentered ? '✓ ' : '') + interfaceCopy('水平居中'),
              disabled: print.disabled ?? false,
              onClick: () => print.onToggle!({ horizontalCentered: !print.horizontalCentered })
            },
            {
              key: 'view-print:vcenter',
              label: (print.verticalCentered ? '✓ ' : '') + interfaceCopy('垂直居中'),
              disabled: print.disabled ?? false,
              onClick: () => print.onToggle!({ verticalCentered: !print.verticalCentered })
            },
            {
              key: 'view-print:left-to-right',
              label: (print.leftToRight ? '✓ ' : '') + interfaceCopy('从左到右打印'),
              disabled: print.disabled ?? false,
              onClick: () => print.onToggle!({ leftToRight: !print.leftToRight })
            }
          ]
        }
      : pending('view-print', interfaceCopy('打印选项')),
    scale?.onSet
      ? {
          key: 'view-scale',
          label: interfaceCopy('打印缩放'),
          disabled: scale.disabled ?? false,
          children: [50, 75, 100, 125, 150, 200].map((value) => ({
            key: `view-scale:${value}`,
            label: ((scale.current ?? 100) === value ? '✓ ' : '') + `${value}%`,
            disabled: scale.disabled ?? false,
            onClick: () => scale.onSet!(value)
          }))
        }
      : pending('view-scale', interfaceCopy('打印缩放')),
    blackWhite?.onToggle
      ? {
          key: 'view-black-white',
          label: (blackWhite.blackAndWhite ? '✓ ' : '') + interfaceCopy('黑白打印'),
          disabled: blackWhite.disabled ?? false,
          onClick: () => blackWhite.onToggle!(!blackWhite.blackAndWhite)
        }
      : pending('view-black-white', interfaceCopy('黑白打印')),
    copies?.onSet
      ? {
          key: 'view-copies',
          label: interfaceCopy('打印份数'),
          disabled: copies.disabled ?? false,
          children: [1, 2, 3, 4, 5, 10].map((value) => ({
            key: `view-copies:${value}`,
            label: ((copies.current ?? 1) === value ? '✓ ' : '') + `${value}`,
            disabled: copies.disabled ?? false,
            onClick: () => copies.onSet!(value)
          }))
        }
      : pending('view-copies', interfaceCopy('打印份数')),
    draft?.onToggle
      ? {
          key: 'view-draft',
          label: (draft.draft ? '✓ ' : '') + interfaceCopy('草稿质量'),
          disabled: draft.disabled ?? false,
          onClick: () => draft.onToggle!(!draft.draft)
        }
      : pending('view-draft', interfaceCopy('草稿质量')),
    cellComments?.onSet
      ? {
          key: 'view-cell-comments',
          label: interfaceCopy('批注打印'),
          disabled: cellComments.disabled ?? false,
          children: (
            [
              ['none', '不打印'],
              ['asDisplayed', '按显示位置'],
              ['atEnd', '工作表末尾']
            ] as const
          ).map(([value, label]) => ({
            key: `view-cell-comments:${value}`,
            label: ((cellComments.current ?? 'none') === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: cellComments.disabled ?? false,
            onClick: () => cellComments.onSet!(value)
          }))
        }
      : pending('view-cell-comments', interfaceCopy('批注打印')),
    errors?.onSet
      ? {
          key: 'view-errors',
          label: interfaceCopy('错误值打印'),
          disabled: errors.disabled ?? false,
          children: (
            [
              ['displayed', '显示错误值'],
              ['blank', '空白'],
              ['dash', '显示为 --']
            ] as const
          ).map(([value, label]) => ({
            key: `view-errors:${value}`,
            label: ((errors.current ?? 'displayed') === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: errors.disabled ?? false,
            onClick: () => errors.onSet!(value)
          }))
        }
      : pending('view-errors', interfaceCopy('错误值打印')),
    oddEvenHeaders?.onToggle
      ? {
          key: 'view-odd-even-headers',
          label: (oddEvenHeaders.differentOddEven ? '✓ ' : '') + interfaceCopy('奇偶页不同页眉'),
          disabled: oddEvenHeaders.disabled ?? false,
          onClick: () => oddEvenHeaders.onToggle!(!oddEvenHeaders.differentOddEven)
        }
      : pending('view-odd-even-headers', interfaceCopy('奇偶页不同页眉')),
    pageBreakZoom?.onSet
      ? {
          key: 'view-page-break-zoom',
          label: interfaceCopy('分页预览缩放'),
          disabled: pageBreakZoom.disabled ?? false,
          children: [50, 75, 100, 125, 150, 200].map((value) => ({
            key: `view-page-break-zoom:${value}`,
            label: ((pageBreakZoom.current ?? 100) === value ? '✓ ' : '') + `${value}%`,
            disabled: pageBreakZoom.disabled ?? false,
            onClick: () => pageBreakZoom.onSet!(value)
          }))
        }
      : pending('view-page-break-zoom', interfaceCopy('分页预览缩放')),
    pageLayoutZoom?.onSet
      ? {
          key: 'view-page-layout-zoom',
          label: interfaceCopy('页面布局视图缩放'),
          disabled: pageLayoutZoom.disabled ?? false,
          children: [50, 75, 100, 125, 150, 200].map((value) => ({
            key: `view-page-layout-zoom:${value}`,
            label: ((pageLayoutZoom.current ?? 100) === value ? '✓ ' : '') + `${value}%`,
            disabled: pageLayoutZoom.disabled ?? false,
            onClick: () => pageLayoutZoom.onSet!(value)
          }))
        }
      : pending('view-page-layout-zoom', interfaceCopy('页面布局视图缩放')),
    normalZoom?.onSet
      ? {
          key: 'view-normal-zoom',
          label: interfaceCopy('普通视图缩放'),
          disabled: normalZoom.disabled ?? false,
          children: [50, 75, 100, 125, 150, 200].map((value) => ({
            key: `view-normal-zoom:${value}`,
            label: ((normalZoom.current ?? 100) === value ? '✓ ' : '') + `${value}%`,
            disabled: normalZoom.disabled ?? false,
            onClick: () => normalZoom.onSet!(value)
          }))
        }
      : pending('view-normal-zoom', interfaceCopy('普通视图缩放')),
    ruler?.onSet
      ? {
          key: 'view-ruler',
          label: (ruler.show ? '✓ ' : '') + interfaceCopy('标尺'),
          disabled: ruler.disabled ?? false,
          onClick: () => ruler.onSet!(!ruler.show)
        }
      : pending('view-ruler', interfaceCopy('标尺')),
    zoomToFit?.onSet
      ? {
          key: 'view-zoom-to-fit',
          label: (zoomToFit.fit ? '✓ ' : '') + interfaceCopy('适应窗口'),
          disabled: zoomToFit.disabled ?? false,
          onClick: () => zoomToFit.onSet!(!zoomToFit.fit)
        }
      : pending('view-zoom-to-fit', interfaceCopy('适应窗口')),
    whitespace?.onSet
      ? {
          key: 'view-whitespace',
          label: interfaceCopy(whitespace.hide ? '显示页边空白' : '隐藏页边空白'),
          disabled: whitespace.disabled ?? false,
          onClick: () => whitespace.onSet!(!whitespace.hide)
        }
      : pending('view-whitespace', interfaceCopy('页边空白')),
    viewMode?.onSet
      ? {
          key: 'view-mode',
          label: interfaceCopy('视图模式'),
          disabled: viewMode.disabled ?? false,
          children: (
            [
              ['normal', '普通'],
              ['pageLayout', '页面布局'],
              ['pageBreakPreview', '分页预览']
            ] as const
          ).map(([value, label]) => ({
            key: `view-mode:${value}`,
            label: ((viewMode.current ?? 'normal') === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: viewMode.disabled ?? false,
            onClick: () => viewMode.onSet!(value)
          }))
        }
      : pending('view-mode', interfaceCopy('视图模式')),
    outlineSymbols?.onSet
      ? {
          key: 'view-outline-symbols',
          label: interfaceCopy(
            (outlineSymbols.show ?? true) ? '隐藏分级显示符号' : '显示分级显示符号'
          ),
          disabled: outlineSymbols.disabled ?? false,
          onClick: () => outlineSymbols.onSet!(!(outlineSymbols.show ?? true))
        }
      : pending('view-outline-symbols', interfaceCopy('分级显示符号')),
    rightToLeft?.onSet
      ? {
          key: 'view-right-to-left',
          label: interfaceCopy(rightToLeft.value ? '从左到右' : '从右到左'),
          disabled: rightToLeft.disabled ?? false,
          onClick: () => rightToLeft.onSet!(!rightToLeft.value)
        }
      : pending('view-right-to-left', interfaceCopy('从右到左')),
    showFormulas?.onSet
      ? {
          key: 'view-show-formulas',
          label: interfaceCopy(showFormulas.show ? '显示计算结果' : '显示公式'),
          disabled: showFormulas.disabled ?? false,
          onClick: () => showFormulas.onSet!(!showFormulas.show)
        }
      : pending('view-show-formulas', interfaceCopy('显示公式')),
    sheetHeaders?.onSet
      ? {
          key: 'view-sheet-headers',
          label: interfaceCopy((sheetHeaders.show ?? true) ? '隐藏行列标题' : '显示行列标题'),
          disabled: sheetHeaders.disabled ?? false,
          onClick: () => sheetHeaders.onSet!(!(sheetHeaders.show ?? true))
        }
      : pending('view-sheet-headers', interfaceCopy('行列标题')),
    showZeros?.onSet
      ? {
          key: 'view-show-zeros',
          label: interfaceCopy((showZeros.show ?? true) ? '隐藏零值' : '显示零值'),
          disabled: showZeros.disabled ?? false,
          onClick: () => showZeros.onSet!(!(showZeros.show ?? true))
        }
      : pending('view-show-zeros', interfaceCopy('零值显示')),
    sheetZoom?.onSet
      ? {
          key: 'view-sheet-zoom',
          label: interfaceCopy('保存显示比例'),
          disabled: sheetZoom.disabled ?? false,
          children: [50, 75, 100, 125, 150, 200].map((value) => ({
            key: `view-sheet-zoom:${value}`,
            label: ((sheetZoom.current ?? 100) === value ? '✓ ' : '') + `${value}%`,
            disabled: sheetZoom.disabled ?? false,
            onClick: () => sheetZoom.onSet!(value)
          }))
        }
      : pending('view-sheet-zoom', interfaceCopy('保存显示比例')),
    firstPageNumber?.onSet
      ? {
          key: 'view-first-page',
          label: interfaceCopy('起始页码'),
          disabled: firstPageNumber.disabled ?? false,
          children: [
            ...[1, 2, 3, 5, 10].map((value) => ({
              key: `view-first-page:${value}`,
              label: ((firstPageNumber.current ?? 1) === value ? '✓ ' : '') + `${value}`,
              disabled: firstPageNumber.disabled ?? false,
              onClick: () => firstPageNumber.onSet!(value)
            })),
            {
              key: 'view-first-page:reset',
              label: interfaceCopy('从 1 开始'),
              disabled: firstPageNumber.disabled || firstPageNumber.current === undefined,
              onClick: () => firstPageNumber.onSet!(undefined)
            }
          ]
        }
      : pending('view-first-page', interfaceCopy('起始页码')),
    pageOrder?.onSet
      ? {
          key: 'view-page-order',
          label: interfaceCopy('打印顺序'),
          disabled: pageOrder.disabled ?? false,
          children: (
            [
              ['downThenOver', '先列后行'],
              ['overThenDown', '先行后列']
            ] as const
          ).map(([value, label]) => ({
            key: `view-page-order:${value}`,
            label:
              ((pageOrder.current ?? 'downThenOver') === value ? '✓ ' : '') + interfaceCopy(label),
            disabled: pageOrder.disabled ?? false,
            onClick: () => pageOrder.onSet!(value)
          }))
        }
      : pending('view-page-order', interfaceCopy('打印顺序')),
    fit?.onSet
      ? {
          key: 'view-fit',
          label: interfaceCopy('缩放至页面'),
          disabled: fit.disabled ?? false,
          children: (
            [
              [{ width: 1, height: 0 }, '1 页宽'],
              [{ width: 1, height: 1 }, '1 页'],
              [{ width: 0, height: 1 }, '1 页高'],
              [{ width: 2, height: 0 }, '2 页宽']
            ] as const
          ).map(([value, label]) => ({
            key: `view-fit:${value.width}x${value.height}`,
            label:
              (fit.current &&
              fit.current.width === value.width &&
              fit.current.height === value.height
                ? '✓ '
                : '') + interfaceCopy(label),
            disabled: fit.disabled ?? false,
            onClick: () => fit.onSet!(value)
          }))
        }
      : pending('view-fit', interfaceCopy('缩放至页面')),
    columnBreak?.onToggle
      ? {
          key: 'view-column-break',
          label: (columnBreak.active ? '✓ ' : '') + interfaceCopy('在选中列左侧分页'),
          disabled: columnBreak.disabled ?? false,
          onClick: columnBreak.onToggle
        }
      : pending('view-column-break', interfaceCopy('在选中列左侧分页')),
    rowBreak?.onToggle
      ? {
          key: 'view-row-break',
          label: (rowBreak.active ? '✓ ' : '') + interfaceCopy('在选中行上方分页'),
          disabled: rowBreak.disabled ?? false,
          onClick: rowBreak.onToggle
        }
      : pending('view-row-break', interfaceCopy('在选中行上方分页')),
    headerFooter?.onSet
      ? {
          key: 'view-header-footer',
          label: interfaceCopy('页眉页脚'),
          disabled: headerFooter.disabled ?? false,
          children: [
            {
              key: 'view-header-footer:page-number',
              label: interfaceCopy('页脚加页码'),
              disabled: headerFooter.disabled ?? false,
              onClick: () => headerFooter.onSet!({ footer: '&C第 &P 页，共 &N 页' })
            },
            {
              key: 'view-header-footer:sheet-name',
              label: interfaceCopy('页眉加工作表名'),
              disabled: headerFooter.disabled ?? false,
              onClick: () => headerFooter.onSet!({ header: '&C&A' })
            },
            {
              key: 'view-header-footer:clear',
              label: interfaceCopy('清除页眉页脚'),
              disabled:
                headerFooter.disabled ||
                (headerFooter.current?.header === undefined &&
                  headerFooter.current?.footer === undefined),
              onClick: () => headerFooter.onSet!({ header: '', footer: '' })
            }
          ]
        }
      : pending('view-header-footer', interfaceCopy('页眉页脚')),
    firstPageHeader?.onToggle
      ? {
          key: 'view-first-page-header',
          label: (firstPageHeader.differentFirst ? '✓ ' : '') + interfaceCopy('首页不同页眉'),
          disabled: firstPageHeader.disabled ?? false,
          onClick: () => firstPageHeader.onToggle!(!firstPageHeader.differentFirst)
        }
      : pending('view-first-page-header', interfaceCopy('首页不同页眉')),
    headerScale?.onToggle
      ? {
          key: 'view-header-scale',
          label: (headerScale.scaleWithDoc ? '✓ ' : '') + interfaceCopy('页眉页脚随文档缩放'),
          disabled: headerScale.disabled ?? false,
          onClick: () => headerScale.onToggle!(!headerScale.scaleWithDoc)
        }
      : pending('view-header-scale', interfaceCopy('页眉页脚随文档缩放')),
    headerAlign?.onToggle
      ? {
          key: 'view-header-align',
          label: (headerAlign.alignWithMargins ? '✓ ' : '') + interfaceCopy('页眉页脚对齐页边距'),
          disabled: headerAlign.disabled ?? false,
          onClick: () => headerAlign.onToggle!(!headerAlign.alignWithMargins)
        }
      : pending('view-header-align', interfaceCopy('页眉页脚对齐页边距')),
    autoPageBreaks?.onToggle
      ? {
          key: 'view-auto-page-breaks',
          label: (autoPageBreaks.value ? '✓ ' : '') + interfaceCopy('自动分页'),
          disabled: autoPageBreaks.disabled ?? false,
          onClick: () => autoPageBreaks.onToggle!(!autoPageBreaks.value)
        }
      : pending('view-auto-page-breaks', interfaceCopy('自动分页')),
    zeroHeight?.onToggle
      ? {
          key: 'view-zero-height',
          label: (zeroHeight.value ? '✓ ' : '') + interfaceCopy('隐藏默认高度行'),
          disabled: zeroHeight.disabled ?? false,
          onClick: () => zeroHeight.onToggle!(!zeroHeight.value)
        }
      : pending('view-zero-height', interfaceCopy('隐藏默认高度行')),
    outlineSummary?.onToggle
      ? {
          key: 'view-outline-summary',
          label: (outlineSummary.summaryBelow ? '✓ ' : '') + interfaceCopy('分级汇总行在明细下方'),
          disabled: outlineSummary.disabled ?? false,
          onClick: () => outlineSummary.onToggle!(!outlineSummary.summaryBelow)
        }
      : pending('view-outline-summary', interfaceCopy('分级汇总行在明细下方')),
    outlineSummaryRight?.onToggle
      ? {
          key: 'view-outline-summary-right',
          label:
            (outlineSummaryRight.summaryRight ? '✓ ' : '') + interfaceCopy('分级汇总列在明细右侧'),
          disabled: outlineSummaryRight.disabled ?? false,
          onClick: () => outlineSummaryRight.onToggle!(!outlineSummaryRight.summaryRight)
        }
      : pending('view-outline-summary-right', interfaceCopy('分级汇总列在明细右侧')),
    printTitles?.onSet
      ? {
          key: 'view-print-titles',
          label: interfaceCopy('打印标题'),
          disabled: printTitles.disabled ?? false,
          children: [
            {
              key: 'view-print-titles:rows',
              label: (printTitles.rows ? '✓ ' : '') + interfaceCopy('重复首行'),
              disabled: printTitles.disabled ?? false,
              onClick: () =>
                printTitles.onSet!({
                  rows: '1:1',
                  ...(printTitles.columns !== undefined ? { columns: printTitles.columns } : {})
                })
            },
            {
              key: 'view-print-titles:columns',
              label: (printTitles.columns ? '✓ ' : '') + interfaceCopy('重复首列'),
              disabled: printTitles.disabled ?? false,
              onClick: () =>
                printTitles.onSet!({
                  ...(printTitles.rows !== undefined ? { rows: printTitles.rows } : {}),
                  columns: 'A:A'
                })
            },
            {
              key: 'view-print-titles:clear',
              label: interfaceCopy('取消打印标题'),
              disabled: printTitles.disabled || (!printTitles.rows && !printTitles.columns),
              onClick: () => printTitles.onSet!({ rows: '', columns: '' })
            }
          ]
        }
      : pending('view-print-titles', interfaceCopy('打印标题')),
    printArea?.onSet
      ? {
          key: 'view-print-area',
          label: interfaceCopy('打印区域'),
          disabled: printArea.disabled ?? false,
          children: [
            {
              key: 'view-print-area:selection',
              label: interfaceCopy('将所选单元格设为打印区域'),
              disabled: printArea.disabled || !printArea.selection,
              onClick: () => printArea.selection && printArea.onSet!(printArea.selection)
            },
            {
              key: 'view-print-area:clear',
              label: interfaceCopy('取消打印区域'),
              disabled: printArea.disabled || !printArea.current,
              onClick: () => printArea.onClear?.()
            }
          ]
        }
      : pending('view-print-area', interfaceCopy('打印区域')),
    {
      key: 'view-theme',
      label: interfaceCopy('深色模式'),
      children:
        grid?.onToggleDark || grid?.onSetThemeMode
          ? buildThemeItems(grid)
          : pendingItems('view-theme', [
              interfaceCopy('浅色模式'),
              interfaceCopy('深色模式'),
              interfaceCopy('跟随系统'),
              interfaceCopy('表格智能反色')
            ])
    },
    {
      key: 'view-grid',
      label: interfaceCopy(gridlines === false ? '显示网格线' : '隐藏网格线'),
      ...(onToggleGridlines
        ? { onClick: onToggleGridlines }
        : { disabled: true, title: interfaceCopy('此功能暂未接入') })
    },
    sheetGridlines?.onSet
      ? {
          key: 'view-sheet-grid',
          label: interfaceCopy((sheetGridlines.show ?? true) ? '保存隐藏网格线' : '保存显示网格线'),
          disabled: sheetGridlines.disabled ?? false,
          onClick: () => sheetGridlines.onSet!(!(sheetGridlines.show ?? true))
        }
      : pending('view-sheet-grid', interfaceCopy('保存网格线设置')),
    { type: 'divider' },
    filter
      ? {
          key: 'view-filter',
          label: interfaceCopy(filter.enabled ? '取消筛选' : '筛选'),
          disabled: filter.disabled === true,
          ...(filter.disabled
            ? {
                title: interfaceCopy('{{v0}} · 请先选择可编辑表格', {
                  v0: interfaceCopy(filter.enabled ? '取消筛选' : '筛选')
                })
              }
            : {}),
          onClick: filter.onToggle
        }
      : pending('view-filter', interfaceCopy('筛选'))
  ];
}
