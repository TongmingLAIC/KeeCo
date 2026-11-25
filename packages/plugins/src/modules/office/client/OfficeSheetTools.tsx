import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button as TextButton, Dropdown } from '@keeco/components/basic';
import {
  ArrowDownAZ,
  ArrowUpAZ,
  Sigma,
  TableCellsMerge,
  Table2,
  UnfoldHorizontal,
  Menu,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  Plus,
  PaintRoller,
  Eraser,
  Filter,
  MoreHorizontal,
  Search,
  Snowflake,
  ListFilter,
  Printer
} from 'lucide-react';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import type { OfficeCommand, XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import {
  sheetAutoColumnWidths,
  sheetColumnName,
  sheetDelimiters,
  sheetRange,
  sheetReferenceRange,
  sheetSortValues,
  sheetSplitValues,
  type SheetDelimiter
} from './officeSheetEditing';
import type { OfficeSession } from './useOfficeSession';
import { OfficeSuiteToolbar } from './OfficeSuiteToolbar';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { OfficeViewActive } from './officeViewState';
import { OfficeSheetExtendedTools } from './OfficeSheetExtendedTools';
import { OfficeSheetMenuButton } from './OfficeSheetMenuButton';
import {
  officeSheetInsertItems,
  officeSheetMenuLayout,
  officeSheetFormulaItems,
  officeSheetViewItems,
  officeSheetFreezeItems,
  officeSheetQuickDataItems,
  officeSheetCommonFunctionItems,
  officeSheetRangeHidden,
  officeSheetRowsHidden,
  SHEET_TABLE_STYLES,
  sheetResizeDisabled,
  type SheetChartType,
  type SheetResizeKind
} from './officeSheetMenus';
import { OfficeSheetSizeDialog } from './OfficeSheetSizeDialog';

/** Keep command positions stable; selection and engine capabilities control availability. */
export function OfficeSheetTools({
  session,
  sheet,
  activeCell,
  range,
  onFormula,
  format,
  onFormat,
  structureLocked,
  formatActions,
  clearFormatAction,
  alignmentAction,
  verticalAction,
  wrapAction,
  numberFormatAction,
  percentAction,
  thousandsAction,
  textRotationAction,
  zoom,
  onZoom,
  gridlines,
  onToggleGridlines,
  cellStyleAction,
  formatPainterAction,
  findAction
}: {
  format?: XlsxCellFormat;
  onFormat?: (patch: Partial<XlsxCellFormat>) => void;
  structureLocked?: boolean;
  formatActions?: ReactNode;
  clearFormatAction?: ReactNode;
  alignmentAction?: ReactNode;
  verticalAction?: ReactNode;
  wrapAction?: ReactNode;
  numberFormatAction?: ReactNode;
  percentAction?: ReactNode;
  thousandsAction?: ReactNode;
  textRotationAction?: ReactNode;
  zoom?: number;
  onZoom?: (zoom: number) => void;
  gridlines?: boolean;
  onToggleGridlines?: () => void;
  cellStyleAction?: ReactNode;
  formatPainterAction?: ReactNode;
  findAction?: ReactNode;
  session: OfficeSession;
  sheet: XlsxSheet;
  activeCell: string;
  range: string;
  onRange: (range: string) => void;
  onFormula: (cell: string, formula: string) => void;
}) {
  useInterfaceLanguage();
  const [toolbarHidden, setToolbarHidden] = useState(false);
  const [resize, setResize] = useState<SheetResizeKind>();
  const [splitError, setSplitError] = useState('');
  const [sortHasHeader, setSortHasHeader] = useState(true);
  const active = useContext(OfficeViewActive);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarWidth, setToolbarWidth] = useState(0);
  useLayoutEffect(() => {
    const element = toolbarRef.current;
    if (!element || !active || toolbarHidden) return;
    setToolbarWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setToolbarWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [active, toolbarHidden]);
  const showExtended = toolbarWidth >= 1180;
  const selected = sheetRange(range);
  const cells = new Map((sheet.cells ?? []).map((cell) => [cell.cell, cell]));
  const commands =
    session.capabilities?.formatCapabilities?.find((item) => item.format === 'xlsx')?.commands ??
    [];
  const locked = Boolean(
    session.busy ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh ||
    sheet.editable === false
  );
  const multiple = Boolean(
    selected && (selected.top !== selected.bottom || selected.left !== selected.right)
  );
  // The kernel only unmerges the exact bounds of a stored mergeCell, so a click
  // on one anchor cell inside a merged block has to send the block's full range.
  // A selection may also span several blocks; unmerge each of them.
  const mergedRanges = selected
    ? (sheet.mergedCells ?? []).filter((ref) => {
        const bounds = sheetRange(ref);
        return (
          Boolean(bounds) &&
          selected.top <= bounds!.bottom &&
          selected.bottom >= bounds!.top &&
          selected.left <= bounds!.right &&
          selected.right >= bounds!.left
        );
      })
    : [];
  const unmergeRanges = mergedRanges.length
    ? mergedRanges
    : selected && multiple
      ? [selected.address]
      : [];
  const execute = (
    command: OfficeCommand,
    ranges: string[] = selected ? [selected.address] : []
  ) => {
    if (!ranges.length || locked) return;
    if (command.type !== 'unmergeCells' && !multiple) return;
    void session.run('transact', {
      commands: ranges.map((range) => ({ ...command, sheetId: sheet.sheetId, range }))
    });
  };
  // Merge and centre: mergeCells plus a range style that centres the merged
  // cell horizontally and vertically. Both commands are already in the kernel.
  const mergeCenterDisabled =
    locked || !multiple || !commands.includes('mergeCells') || !commands.includes('setRangeStyle');
  const mergeCenter = () => {
    if (!selected || mergeCenterDisabled) return;
    void session.run('transact', {
      commands: [
        { type: 'mergeCells', sheetId: sheet.sheetId, range: selected.address },
        {
          type: 'setRangeStyle',
          sheetId: sheet.sheetId,
          range: selected.address,
          style: { align: 'center', vertical: 'center' }
        }
      ]
    });
  };
  const rowHeightDisabled = locked || !selected || !commands.includes('setRowHeight');
  const resizeDisabled = (kind: SheetResizeKind) =>
    sheetResizeDisabled(kind, Boolean(selected), locked, commands);
  const setSelectedRowHeight = (height: number) => {
    if (!selected || rowHeightDisabled) return;
    void session.run('transact', {
      commands: Array.from({ length: selected.bottom - selected.top + 1 }, (_, index) => ({
        type: 'setRowHeight',
        sheetId: sheet.sheetId,
        row: selected.top + index,
        height
      }))
    });
  };
  const freezeDisabled = locked || !commands.includes('freezePanes');
  const freeze = (frozenRows: number, frozenColumns: number) => {
    if (freezeDisabled) return;
    void session.run('transact', {
      commands: [{ type: 'freezePanes', sheetId: sheet.sheetId, frozenRows, frozenColumns }]
    });
  };
  const hiddenColumns = sheet.hiddenColumns ?? [];
  const hideColumnsDisabled = locked || !selected || !commands.includes('setColumnHidden');
  const hideColumns = () => {
    if (!selected || hideColumnsDisabled) return;
    const hide = !officeSheetRangeHidden(selected.address, hiddenColumns);
    void session.run('transact', {
      commands: [
        {
          type: 'setColumnHidden',
          sheetId: sheet.sheetId,
          column: `${sheetColumnName(selected.left)}:${sheetColumnName(selected.right)}`,
          hidden: hide
        }
      ]
    });
  };
  const hiddenRows = sheet.hiddenRows ?? [];
  const hideRowsDisabled = locked || !selected || !commands.includes('setRowHidden');
  const hideRows = () => {
    if (!selected || hideRowsDisabled) return;
    const hide = !officeSheetRowsHidden(selected.address, hiddenRows);
    void session.run('transact', {
      commands: [
        {
          type: 'setRowHidden',
          sheetId: sheet.sheetId,
          row: `${selected.top}:${selected.bottom}`,
          hidden: hide
        }
      ]
    });
  };
  // Turning a filter on writes an autoFilter over the selection; turning it off
  // removes the existing one, so the same entry toggles both ways.
  const filterDisabled = locked || !selected || !commands.includes('setAutoFilter');
  const filterEnabled = Boolean(sheet.autoFilter);
  const toggleFilter = () => {
    if (filterDisabled || !selected) return;
    void session.run('transact', {
      commands: [
        {
          type: 'setAutoFilter',
          sheetId: sheet.sheetId,
          range: selected.address,
          enabled: !filterEnabled
        }
      ]
    });
  };
  // Auto width writes one command per column; every other resize opens the
  // size dialog so the reader can enter an exact value.
  const runResize = (kind: SheetResizeKind) => {
    if (kind !== 'autoWidth') {
      setResize(kind);
      return;
    }
    if (!selected || locked || !commands.includes('setColumnWidth')) return;
    const widths = sheetAutoColumnWidths(cells, selected);
    if (!widths.length) return;
    void session.run('transact', {
      commands: widths.map(({ column, width }) => ({
        type: 'setColumnWidth' as const,
        sheetId: sheet.sheetId,
        column,
        width
      }))
    });
  };
  const sortOptionDisabled =
    locked || !selected || selected.top === selected.bottom || !commands.includes('setRangeValues');
  const sortDisabled =
    sortOptionDisabled || Boolean(sortHasHeader && selected && selected.bottom - selected.top < 2);
  const sort = (descending: boolean, sortColumn = 0) => {
    if (!selected || sortDisabled) return;
    const sorted = sheetSortValues(
      cells,
      sheet.sheetId,
      selected.address,
      descending,
      sortHasHeader,
      sortColumn
    );
    if (!sorted) return;
    void session.run('transact', { commands: [sorted.command] });
  };
  // A chart needs at least a 2×2 block: a category column plus one value column.
  const chartDisabled = Boolean(
    locked ||
    !selected ||
    !commands.includes('insertChart') ||
    selected.top === selected.bottom ||
    selected.left === selected.right
  );
  const insertChart = (chartType: SheetChartType) => {
    if (chartDisabled || !selected || (chartType === 'pie' && selected.right - selected.left !== 1))
      return;
    void session.run('transact', {
      commands: [
        { type: 'insertChart', sheetId: sheet.sheetId, range: selected.address, chartType }
      ]
    });
  };
  const selectedTables = (sheet.tables ?? []).filter((table) => {
    const area = sheetReferenceRange(table.ref);
    return (
      area &&
      selected &&
      area.left <= selected.right &&
      area.right >= selected.left &&
      area.top <= selected.bottom &&
      area.bottom >= selected.top
    );
  });
  const selectedTable = selectedTables.length === 1 ? selectedTables[0] : undefined;
  const tableDisabled = Boolean(
    locked ||
    !selected ||
    !commands.includes('setTable') ||
    selected.bottom === selected.top ||
    selectedTables.length > 0
  );
  // A custom sort names the header cell of each column so the reader can pick
  // the key without counting offsets; the index is relative to the selection.
  // The entries stay flat because a third menu level is hard to reach with a
  // keyboard and does not open reliably inside the toolbar popover.
  const sortColumnItems = selected
    ? Array.from({ length: selected.right - selected.left + 1 }, (_, index) => {
        const column = selected.left + index;
        const header = cells.get(`${sheetColumnName(column)}${selected.top}`)?.value;
        const text = sortHasHeader ? (header?.trim() ?? '') : '';
        const name = text
          ? interfaceCopy('{{v0}}（{{v1}}）', {
              v0: sheetColumnName(column),
              v1: [...text].slice(0, 24).join('')
            })
          : sheetColumnName(column);
        return [
          {
            key: `column:${index}:asc`,
            label: interfaceCopy('{{v0}} 升序', { v0: name }),
            onClick: () => sort(false, index)
          },
          {
            key: `column:${index}:desc`,
            label: interfaceCopy('{{v0}} 降序', { v0: name }),
            onClick: () => sort(true, index)
          }
        ];
      }).flat()
    : [];
  const customSortDisabled = sortDisabled || !sortColumnItems.length;
  const sortHeaderItem = {
    key: 'sort-header',
    label: interfaceCopy(sortHasHeader ? '取消保留表头' : '保留首行为表头'),
    disabled: sortOptionDisabled,
    onClick: () => setSortHasHeader((current) => !current)
  };
  // Text to Columns reads the selection's leftmost column and writes the parts
  // to its right, so the split needs loaded cells and the range writer only.
  const splitDisabled = locked || !selected || !commands.includes('setRangeValues');
  const splitColumn = (delimiter: SheetDelimiter) => {
    if (splitDisabled || !selected) return;
    const window = sheet.window;
    const loadedRange = window
      ? `${sheetColumnName(window.columnStart)}${window.rowStart}:${sheetColumnName(window.columnStart + window.columnCount - 1)}${window.rowStart + window.rowCount - 1}`
      : session.document?.result?.inspect?.partial
        ? undefined
        : 'A1:AN500';
    const split = sheetSplitValues(cells, sheet.sheetId, selected.address, delimiter, loadedRange);
    if (!split) {
      setSplitError(
        interfaceCopy('无法分列：请选择完整加载且不含公式的文字列，并确保右侧目标区域为空。')
      );
      return;
    }
    setSplitError('');
    void session.run('transact', { commands: [split.command] });
  };
  const actions = [
    {
      command: 'mergeCells',
      label: interfaceCopy('合并'),
      icon: TableCellsMerge,
      run: () => execute({ type: 'mergeCells' })
    },
    {
      command: 'unmergeCells',
      label: interfaceCopy('取消合并'),
      icon: UnfoldHorizontal,
      run: () => execute({ type: 'unmergeCells' }, unmergeRanges)
    },
    {
      command: 'setRangeValues',
      sort: true as const,
      label: interfaceCopy('按选区首列升序排序'),
      icon: ArrowDownAZ,
      run: () => sort(false)
    },
    {
      command: 'setRangeValues',
      sort: true as const,
      label: interfaceCopy('按选区首列降序排序'),
      icon: ArrowUpAZ,
      run: () => sort(true)
    },
    {
      command: 'setCellFormula',
      label: interfaceCopy('求和'),
      icon: Sigma,
      run: () => {
        if (!selected) return;
        onFormula(
          selected.bottom < 1048576
            ? `${sheetColumnName(selected.left)}${selected.bottom + 1}`
            : activeCell,
          `=SUM(${selected.address})`
        );
      }
    }
  ];
  const sortActions = actions.filter((action) => 'sort' in action && action.sort);
  // The function shortcuts write a formula just below the selection, matching
  // the toolbar's Σ button; without a range the active cell receives it.
  const insertFunction = (functionName: string) => {
    if (locked) return;
    const area = sheetReferenceRange(range) ?? sheetReferenceRange(activeCell);
    if (!area) return;
    const target =
      area.bottom < 1048576 ? `${sheetColumnName(area.left)}${area.bottom + 1}` : activeCell;
    onFormula(target, `=${functionName}(${area.address})`);
  };
  const formulaDisabled = locked || !commands.includes('setCellFormula');
  const commandButton = ({ command, label, icon: Icon, run }: (typeof actions)[number]) => (
    <TextButton
      key={label}
      type="text"
      size="small"
      aria-label={label}
      title={
        !commands.includes(command)
          ? interfaceCopy('{{v0}} · 此功能暂未接入', { v0: label })
          : multiple
            ? label
            : interfaceCopy('{{v0}} · 请先选择多个单元格', { v0: label })
      }
      disabled={locked || !multiple || !commands.includes(command)}
      onClick={run}
    >
      <Icon size={14} />
    </TextButton>
  );
  const tableStyleDisabled =
    locked ||
    (selectedTable
      ? !commands.includes('setTableStyle')
      : tableDisabled || selectedTables.length > 0);
  const tableStyleAction = (
    <OfficeSheetMenuButton
      label={interfaceCopy('表格样式')}
      icon={Table2}
      items={[
        ...SHEET_TABLE_STYLES.map((style) => ({
          key: `table-style:${selectedTable?.name ?? 'selection'}:${style}`,
          label: selectedTable
            ? `${selectedTable.name} · ${style}${style === selectedTable.style ? ' ✓' : ''}`
            : style,
          disabled: tableStyleDisabled,
          onClick: () => {
            if (tableStyleDisabled || !selected) return;
            void session.run('transact', {
              commands: [
                selectedTable
                  ? {
                      type: 'setTableStyle',
                      sheetId: sheet.sheetId,
                      tableName: selectedTable.name,
                      styleName: style
                    }
                  : {
                      type: 'setTable',
                      sheetId: sheet.sheetId,
                      range: selected.address,
                      styleName: style
                    }
              ]
            });
          }
        })),
        ...(selectedTable
          ? [
              {
                key: 'table-style:remove',
                label: interfaceCopy('取消表格样式并转换为普通区域'),
                disabled: locked || !commands.includes('removeTable'),
                onClick: () => {
                  if (locked || !commands.includes('removeTable')) return;
                  void session.run('transact', {
                    commands: [
                      { type: 'removeTable', sheetId: sheet.sheetId, tableName: selectedTable.name }
                    ]
                  });
                }
              }
            ]
          : [])
      ]}
    />
  );
  const extended = (
    <OfficeSheetExtendedTools
      format={format}
      onFormat={onFormat}
      structureLocked={structureLocked}
      alignmentAction={alignmentAction}
      verticalAction={verticalAction}
      wrapAction={wrapAction}
      tableStyleAction={tableStyleAction}
      numberFormatAction={numberFormatAction}
      textRotationAction={textRotationAction}
      percentAction={percentAction}
      thousandsAction={thousandsAction}
      cellStyleAction={cellStyleAction}
      mergeAction={
        <OfficeSheetMenuButton
          label={interfaceCopy('合并单元格')}
          icon={TableCellsMerge}
          items={[
            {
              key: 'merge',
              label: interfaceCopy('合并单元格'),
              disabled: locked || !multiple || !commands.includes('mergeCells'),
              onClick: actions[0]!.run
            },
            {
              key: 'merge-center',
              label: interfaceCopy('合并并居中'),
              disabled: mergeCenterDisabled,
              onClick: mergeCenter
            },
            { type: 'divider' },
            {
              key: 'unmerge',
              label: interfaceCopy('取消合并'),
              disabled: locked || !unmergeRanges.length || !commands.includes('unmergeCells'),
              onClick: actions[1]!.run
            }
          ]}
        />
      }
    />
  );
  if (!active) return null;
  if (toolbarHidden)
    return (
      <div
        className="office-sheet-toolbar-shell is-hidden"
        role="toolbar"
        aria-label={interfaceCopy('选区编辑')}
      >
        <TextButton
          type="text"
          size="small"
          title={interfaceCopy('展开工具栏')}
          aria-label={interfaceCopy('展开表格工具栏')}
          aria-expanded={false}
          onClick={() => setToolbarHidden(false)}
        >
          <ChevronsDown size={14} />
        </TextButton>
      </div>
    );
  return (
    <div
      ref={toolbarRef}
      className={`office-sheet-toolbar-shell${toolbarHidden ? ' is-hidden' : ''}`}
      role="toolbar"
      aria-label={interfaceCopy('选区编辑')}
    >
      <div className="office-context-actions office-sheet-range-actions office-sheet-visible-tools office-hover-actions">
        <Dropdown
          trigger={['click']}
          destroyOnHidden
          menu={{
            ...officeSheetMenuLayout,
            triggerSubMenuAction: 'click',
            expandIcon: <ChevronRight size={12} aria-hidden />,
            items: [
              {
                key: 'insert',
                label: interfaceCopy('插入'),
                children: officeSheetInsertItems(
                  range,
                  false,
                  chartDisabled ? undefined : insertChart
                )
              },
              {
                key: 'data',
                label: interfaceCopy('数据'),
                children: [
                  { key: 'pivot', label: interfaceCopy('数据透视表'), disabled: true },
                  {
                    key: 'filter',
                    label: interfaceCopy(filterEnabled ? '取消筛选' : '筛选'),
                    disabled: filterDisabled,
                    onClick: toggleFilter
                  },
                  {
                    key: 'sort',
                    label: interfaceCopy('排序'),
                    children: [
                      sortHeaderItem,
                      ...sortActions.map((action) => ({
                        key: action.label,
                        label: action.label,
                        disabled: sortDisabled,
                        onClick: action.run
                      })),
                      customSortDisabled
                        ? {
                            key: 'custom-sort',
                            label: interfaceCopy('自定义排序'),
                            disabled: true
                          }
                        : {
                            key: 'custom-sort',
                            label: interfaceCopy('自定义排序'),
                            children: sortColumnItems
                          }
                    ]
                  },
                  {
                    key: 'split',
                    label: interfaceCopy('分列'),
                    disabled: splitDisabled,
                    children: sheetDelimiters.map(([kind, label]) => ({
                      key: `split:${kind}`,
                      label: interfaceCopy('按{{v0}}分列', { v0: interfaceCopy(label) }),
                      disabled: splitDisabled,
                      onClick: () => splitColumn(kind)
                    }))
                  },
                  ...[
                    interfaceCopy('条件格式'),
                    interfaceCopy('分组'),
                    interfaceCopy('数据验证'),
                    interfaceCopy('下拉选项')
                  ].map((label) => ({
                    key: label,
                    label,
                    disabled: true
                  }))
                ]
              },
              {
                key: 'formula',
                label: interfaceCopy('公式'),
                children: officeSheetFormulaItems(insertFunction, formulaDisabled)
              },
              {
                key: 'view',
                label: interfaceCopy('视图'),
                children: officeSheetViewItems(
                  activeCell,
                  freeze,
                  freezeDisabled,
                  setSelectedRowHeight,
                  rowHeightDisabled,
                  selected ? (kind) => runResize(kind) : undefined,
                  resizeDisabled,
                  { current: zoom, onZoom },
                  { gridlines, onToggleGridlines },
                  selected
                    ? {
                        hidden: officeSheetRangeHidden(selected.address, hiddenColumns),
                        onShowAll:
                          !locked && commands.includes('setColumnHidden') && hiddenColumns.length
                            ? () => {
                                void session.run('transact', {
                                  commands: hiddenColumns.map((column) => ({
                                    type: 'setColumnHidden',
                                    sheetId: sheet.sheetId,
                                    column,
                                    hidden: false
                                  }))
                                });
                              }
                            : undefined,
                        onToggle: hideColumns,
                        disabled: hideColumnsDisabled
                      }
                    : undefined,
                  selected
                    ? {
                        hidden: officeSheetRowsHidden(selected.address, hiddenRows),
                        onShowAll:
                          !locked && commands.includes('setRowHidden') && hiddenRows.length
                            ? () => {
                                void session.run('transact', {
                                  commands: hiddenRows.map((row) => ({
                                    type: 'setRowHidden',
                                    sheetId: sheet.sheetId,
                                    row: String(row),
                                    hidden: false
                                  }))
                                });
                              }
                            : undefined,
                        onToggle: hideRows,
                        disabled: hideRowsDisabled
                      }
                    : undefined
                )
              }
            ]
          }}
        >
          <TextButton
            type="text"
            size="small"
            data-control="sheet-menu"
            aria-label={interfaceCopy('表格菜单')}
          >
            <Menu size={14} />
            <span className="office-sheet-command-label">{interfaceCopy('菜单')}</span>
            <ChevronDown size={12} />
          </TextButton>
        </Dropdown>
        <OfficeSuiteToolbar
          section="history"
          session={session}
          zoom={zoom ?? 100}
          onZoom={onZoom ?? (() => {})}
        />
        <OfficeSuiteToolbar
          section="view"
          session={session}
          zoom={zoom ?? 100}
          onZoom={onZoom ?? (() => {})}
          zoomable={Boolean(onZoom)}
        />
        {formatPainterAction ?? (
          <OfficePendingCommand label={interfaceCopy('格式刷')} icon={PaintRoller} compact />
        )}
        {clearFormatAction ?? (
          <OfficePendingCommand label={interfaceCopy('清除格式')} icon={Eraser} compact />
        )}
        <OfficeSheetInsertMenu
          range={range}
          insertChart={chartDisabled ? undefined : insertChart}
        />
        {formatActions}
        {showExtended ? extended : null}
      </div>
      <div className="office-sheet-toolbar-quick">
        <div className="office-sheet-overflow-trigger">
          <OfficeToolbarPopover
            placement="bottomRight"
            trigger={(open) => (
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('更多表格工具')}
                title={interfaceCopy('更多功能')}
                aria-expanded={open}
              >
                <MoreHorizontal size={16} />
              </TextButton>
            )}
          >
            <div
              className="office-sheet-more-panel"
              role="group"
              aria-label={interfaceCopy('更多表格工具')}
            >
              {!showExtended ? extended : null}
              <div className="office-sheet-more-range">
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('筛选')}
                  aria-pressed={filterEnabled}
                  title={
                    !commands.includes('setAutoFilter')
                      ? interfaceCopy('筛选 · 此功能暂未接入')
                      : filterEnabled
                        ? interfaceCopy('取消筛选')
                        : interfaceCopy('在选区上启用筛选')
                  }
                  disabled={filterDisabled}
                  onClick={toggleFilter}
                >
                  <Filter size={14} />
                </TextButton>
                <OfficeSheetMenuButton
                  label={interfaceCopy('冻结')}
                  icon={Snowflake}
                  items={officeSheetFreezeItems(activeCell, freeze, freezeDisabled)}
                />
                <OfficeSheetMenuButton
                  label={interfaceCopy('排序')}
                  icon={ArrowDownAZ}
                  items={[
                    sortHeaderItem,
                    ...sortActions.map((action, index) => ({
                      key: action.label,
                      label: index === 0 ? interfaceCopy('升序') : interfaceCopy('降序'),
                      title: sortHasHeader
                        ? interfaceCopy('{{v0}}，以首行为表头', { v0: action.label })
                        : action.label,
                      disabled: sortDisabled,
                      onClick: action.run
                    })),
                    customSortDisabled
                      ? {
                          key: 'custom-sort',
                          label: interfaceCopy('自定义排序'),
                          disabled: true
                        }
                      : {
                          key: 'custom-sort',
                          label: interfaceCopy('自定义排序'),
                          children: sortColumnItems
                        }
                  ]}
                />
                <span className="office-sheet-split-command">
                  {commandButton(actions[4]!)}
                  <OfficeSheetMenuButton
                    label={interfaceCopy('求和更多选项')}
                    items={officeSheetCommonFunctionItems(insertFunction, formulaDisabled)}
                  />
                </span>
                <OfficeSheetMenuButton
                  label={interfaceCopy('数据')}
                  icon={ListFilter}
                  items={officeSheetQuickDataItems(range, {
                    run: splitColumn,
                    disabled: splitDisabled
                  })}
                />
                <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} compact />
              </div>
            </div>
          </OfficeToolbarPopover>
        </div>
        {findAction ?? (
          <OfficePendingCommand label={interfaceCopy('查找和替换')} icon={Search} compact />
        )}
        <TextButton
          type="text"
          size="small"
          title={toolbarHidden ? interfaceCopy('展开工具栏') : interfaceCopy('收起工具栏')}
          aria-label={
            toolbarHidden ? interfaceCopy('展开表格工具栏') : interfaceCopy('收起表格工具栏')
          }
          aria-expanded={!toolbarHidden}
          onClick={() => setToolbarHidden(!toolbarHidden)}
        >
          <ChevronDown size={14} />
        </TextButton>
      </div>
      {splitError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {splitError}
        </StatusNotice>
      ) : null}
      {resize && selected ? (
        <OfficeSheetSizeDialog
          kind={resize}
          sheetId={sheet.sheetId}
          range={selected}
          session={session}
          disabled={resizeDisabled(resize)}
          onClose={() => setResize(undefined)}
        />
      ) : null}
    </div>
  );
}

function OfficeSheetInsertMenu({
  range,
  insertChart
}: {
  range: string;
  insertChart?: (chartType: SheetChartType) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <Dropdown
      trigger={['click']}
      destroyOnHidden
      open={open}
      onOpenChange={setOpen}
      menu={{
        ...officeSheetMenuLayout,
        items: officeSheetInsertItems(range, true, insertChart),
        triggerSubMenuAction: 'click',
        expandIcon: <ChevronRight size={12} aria-hidden />
      }}
    >
      <TextButton
        type="text"
        size="small"
        data-control="sheet-insert"
        aria-label={interfaceCopy('表格插入')}
        aria-expanded={open}
      >
        <Plus size={14} />
        <span className="office-sheet-command-label">{interfaceCopy('插入')}</span>
        <ChevronDown size={12} />
      </TextButton>
    </Dropdown>
  );
}
