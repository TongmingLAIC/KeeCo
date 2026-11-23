import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { MenuProps } from '@keeco/components/basic';
import { sheetColumnName, sheetRange } from './officeSheetEditing';

type Items = NonNullable<MenuProps['items']>;
/** Shift tall nested menus into the viewport instead of only flipping their anchor. */
export const officeSheetMenuLayout: Pick<MenuProps, 'rootClassName' | 'builtinPlacements'> = {
  rootClassName: 'office-sheet-command-menu',
  builtinPlacements: {
    rightTop: { points: ['tl', 'tr'], overflow: { adjustX: true, adjustY: true, shiftY: true } },
    leftTop: { points: ['tr', 'tl'], overflow: { adjustX: true, adjustY: true, shiftY: true } }
  }
};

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
const pendingItems = (prefix: string, labels: string[]): Items =>
  labels.map((label, index) => pending(`${prefix}:${index}`, label));

/** Labels and order were observed in the WorkBuddy sheet editor; no new write commands. */
export function officeSheetInsertItems(range: string, quick = false): Items {
  const selected = sheetRange(range);
  const rows = selected ? selected.bottom - selected.top + 1 : 1;
  const columns = selected ? selected.right - selected.left + 1 : 1;
  const rowItems = {
    key: 'insert-rows',
    label: quick ? interfaceCopy('行列') : interfaceCopy('插入行列'),
    children: pendingItems('insert-rows', [
      interfaceCopy('在上方插入{{v0}}行', { v0: rows }),
      interfaceCopy('在下方插入{{v0}}行', { v0: rows }),
      interfaceCopy('在左侧插入{{v0}}列', { v0: columns }),
      interfaceCopy('在右侧插入{{v0}}列', { v0: columns })
    ])
  };
  const cells = {
    key: 'insert-cells',
    label: interfaceCopy('单元格'),
    children: pendingItems('insert-cells', [
      interfaceCopy('插入单元格，现有单元格右移'),
      interfaceCopy('插入单元格，现有单元格下移')
    ])
  };
  const objects = pendingItems('insert-object', [
    interfaceCopy('图表'),
    interfaceCopy('迷你图'),
    interfaceCopy('形状'),
    interfaceCopy('链接')
  ]);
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

export const officeSheetCommonFunctionItems = pendingItems('formula-common', [
  'SUM 求和',
  'AVERAGE 平均值',
  'COUNT 计数值',
  'MAX 最大值',
  'MIN 最小值',
  'ID 身份证',
  'LOOKUP',
  'INT',
  'ISNA',
  '更多函数'
]);

export const officeSheetFormulaItems: Items = [
  {
    key: 'formula-common',
    get label() {
      return interfaceCopy('常用函数');
    },
    children: officeSheetCommonFunctionItems
  },
  ...pendingItems('formula-category', [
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
  ]),
  { type: 'divider' },
  ...pendingItems('formula-tools', ['名称管理', '快速创建', '计算选项'])
];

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

export function officeSheetQuickDataItems(range: string): Items {
  const selected = sheetRange(range);
  const columns = selected
    ? `${sheetColumnName(selected.left)} - ${sheetColumnName(selected.right)}`
    : '';
  const rows = selected ? `${selected.top} - ${selected.bottom}` : '';
  return pendingItems('quick-data', [
    interfaceCopy('数据验证'),
    interfaceCopy('条件格式'),
    interfaceCopy('分列'),
    interfaceCopy('将 [{{v0}}] 列分为一组', { v0: columns }),
    interfaceCopy('取消 [{{v0}}] 列分组', { v0: columns }),
    interfaceCopy('将 [{{v0}}] 行分为一组', { v0: rows }),
    interfaceCopy('取消 [{{v0}}] 行分组', { v0: rows })
  ]);
}

export function officeSheetViewItems(
  activeCell: string,
  freeze?: (frozenRows: number, frozenColumns: number) => void,
  freezeDisabled = false,
  setSelectedRowHeight?: (height: number) => void,
  rowHeightDisabled = true,
  setSelectedColumnWidth?: (width: number) => void,
  columnWidthDisabled = true
): Items {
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
        {
          key: 'view-size:column-width',
          label: interfaceCopy('列宽设为…'),
          disabled: columnWidthDisabled,
          children: [8, 12, 16, 20, 24, 32].map((width) => ({
            key: `view-size:column-width:${width}`,
            label: interfaceCopy('{{v0}} 字符', { v0: width }),
            disabled: columnWidthDisabled,
            onClick: () => setSelectedColumnWidth?.(width)
          }))
        },
        ...pendingItems('view-size', [
          interfaceCopy('自动设置行高'),
          interfaceCopy('恢复默认列宽'),
          interfaceCopy('自动设置列宽'),
          interfaceCopy('自动调整行高与列宽')
        ])
      ]
    },
    {
      key: 'view-zoom',
      label: interfaceCopy('显示比例'),
      children: pendingItems(
        'view-zoom',
        [25, 50, 75, 100, 125, 150, 200, 300, 400].map((value) => `${value}%`)
      )
    },
    {
      key: 'view-theme',
      label: interfaceCopy('深色模式'),
      children: pendingItems('view-theme', [
        interfaceCopy('浅色模式'),
        interfaceCopy('深色模式'),
        interfaceCopy('跟随系统'),
        interfaceCopy('表格智能反色')
      ])
    },
    pending('view-grid', interfaceCopy('隐藏网格线')),
    { type: 'divider' },
    pending('view-filter', interfaceCopy('筛选'))
  ];
}
