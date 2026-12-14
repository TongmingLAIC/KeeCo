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
  sheetAutoRowHeights,
  sheetColumnName,
  sheetDelimiters,
  sheetRange,
  sheetReferenceRange,
  sheetSortValues,
  sheetSplitValues,
  sheetDedupeRows,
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
  officeSheetDeleteItems,
  officeSheetMenuLayout,
  officeSheetFormulaItems,
  officeSheetViewItems,
  officeSheetFreezeItems,
  officeSheetQuickDataItems,
  officeSheetCommonFunctionItems,
  officeSheetRangeHidden,
  officeSheetRowsHidden,
  sheetPageMarginPreset,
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
  decreaseIndentAction,
  increaseIndentAction,
  lockedAction,
  formulaHiddenAction,
  numberFormatAction,
  percentAction,
  thousandsAction,
  increaseDecimalAction,
  decreaseDecimalAction,
  textRotationAction,
  zoom,
  onZoom,
  gridlines,
  onToggleGridlines,
  dark,
  onToggleDark,
  themeMode,
  onSetThemeMode,
  invert,
  onToggleInvert,
  cellStyleAction,
  formatPainterAction,
  findAction,
  onDataValidation,
  onConditionalFormat,
  onHyperlink,
  onNameManager,
  onCalcMode,
  calcMode,
  onQuickName,
  onFunctionLibrary,
  onPrint
}: {
  format?: XlsxCellFormat;
  onFormat?: (patch: Partial<XlsxCellFormat>) => void;
  structureLocked?: boolean;
  formatActions?: ReactNode;
  clearFormatAction?: ReactNode;
  alignmentAction?: ReactNode;
  verticalAction?: ReactNode;
  wrapAction?: ReactNode;
  decreaseIndentAction?: ReactNode;
  increaseIndentAction?: ReactNode;
  lockedAction?: ReactNode;
  formulaHiddenAction?: ReactNode;
  numberFormatAction?: ReactNode;
  percentAction?: ReactNode;
  thousandsAction?: ReactNode;
  increaseDecimalAction?: ReactNode;
  decreaseDecimalAction?: ReactNode;
  textRotationAction?: ReactNode;
  zoom?: number;
  onZoom?: (zoom: number) => void;
  gridlines?: boolean;
  onToggleGridlines?: () => void;
  /** Whether the sheet chrome uses a dark palette; explicit cell fills stay. */
  dark?: boolean;
  onToggleDark?: () => void;
  /** The chosen theme; 'system' follows the OS preference and supersedes `dark`. */
  themeMode?: 'light' | 'dark' | 'system';
  onSetThemeMode?: (mode: 'light' | 'dark' | 'system') => void;
  /** Whether cell fills/ink are inverted in dark mode; the file keeps its colours. */
  invert?: boolean;
  onToggleInvert?: () => void;
  cellStyleAction?: ReactNode;
  formatPainterAction?: ReactNode;
  findAction?: ReactNode;
  /** Open the dropdown-validation dialog for the current selection. */
  onDataValidation?: () => void;
  /** Open the conditional-format dialog for the current selection. */
  onConditionalFormat?: () => void;
  /** Open the hyperlink dialog for one cell; absent keeps 链接 as a placeholder. */
  onHyperlink?: (cell: string) => void;
  /** Open the workbook name-manager dialog (公式 → 名称管理). */
  onNameManager?: () => void;
  /** Set the workbook calculation mode; absent keeps 计算选项 a placeholder. */
  onCalcMode?: (mode: 'auto' | 'manual') => void;
  /** Current calculation mode from the workbook, for the 计算选项 checkmark. */
  calcMode?: 'auto' | 'manual';
  /** Open the quick-name dialog to name the current selection (公式 → 快速创建). */
  onQuickName?: () => void;
  /** Open the function library (公式 → 函数库…); absent keeps it a placeholder. */
  onFunctionLibrary?: () => void;
  /** Open the print preview; absent keeps 打印 as a roadmap placeholder. */
  onPrint?: () => void;
  session: OfficeSession;
  sheet: XlsxSheet;
  activeCell: string;
  range: string;
  onRange: (range: string) => void;
  onFormula: (cell: string, formula: string) => void;
}) {
  useInterfaceLanguage();
  const [toolbarHidden, setToolbarHidden] = useState(false);
  const [resize, setResize] = useState<'row' | 'column'>();
  const [splitError, setSplitError] = useState('');
  const [sortHasHeader, setSortHasHeader] = useState(true);
  const [chartShowValues, setChartShowValues] = useState(false);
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
  const draftPrefix = `cell:${sheet.sheetId}:`;
  for (const [key, draftValue] of Object.entries(session.values ?? {})) {
    if (!key.startsWith(draftPrefix)) continue;
    const address = key.slice(draftPrefix.length);
    if (!address) continue;
    const existing = cells.get(address);
    const formula = draftValue.startsWith('=') ? draftValue.slice(1) : undefined;
    cells.set(address, {
      cell: address,
      value: draftValue,
      ...(formula === undefined ? { rawValue: draftValue } : { formula }),
      ...(existing?.format ? { format: existing.format } : {}),
      truncated: false
    });
  }
  // The inspect payload loads one window at a time. Sorting and Text to Columns
  // must tell a blank cell from a cell that was never loaded, so both read the
  // same description of the loaded area: the sheet window when present, the
  // complete first page for a full inspect, and nothing when a partial inspect
  // has no window to trust.
  const loadedWindow = sheet.window;
  const loadedRange = loadedWindow
    ? `${sheetColumnName(loadedWindow.columnStart)}${loadedWindow.rowStart}:${sheetColumnName(loadedWindow.columnStart + loadedWindow.columnCount - 1)}${loadedWindow.rowStart + loadedWindow.rowCount - 1}`
    : session.document?.result?.inspect?.partial
      ? undefined
      : 'A1:AN500';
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
  const window = sheet.window;
  const selectionLoaded =
    !window ||
    (selected &&
      selected.top >= window.rowStart &&
      selected.bottom < window.rowStart + window.rowCount &&
      selected.left >= window.columnStart &&
      selected.right < window.columnStart + window.columnCount);
  const resizeDisabled = (kind: SheetResizeKind) =>
    sheetResizeDisabled(kind, Boolean(selected), locked, commands) ||
    ((kind === 'autoHeight' || kind === 'autoBoth') && !selectionLoaded);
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
  const insertRowsDisabled = locked || !selected || !commands.includes('insertRows');
  const insertRows = ({ at, count }: { at: number; count: number }) => {
    if (insertRowsDisabled) return;
    void session.run('transact', {
      commands: [{ type: 'insertRows', sheetId: sheet.sheetId, atRow: at, count }]
    });
  };
  const insertColumnsDisabled = locked || !selected || !commands.includes('insertColumns');
  const insertColumns = ({ at, count }: { at: number; count: number }) => {
    if (insertColumnsDisabled) return;
    void session.run('transact', {
      commands: [{ type: 'insertColumns', sheetId: sheet.sheetId, atCol: at, count }]
    });
  };
  const insertCellsDisabled = locked || !selected || !commands.includes('insertCells');
  const insertCells = (shift: 'right' | 'down') => {
    if (insertCellsDisabled || !selected) return;
    void session.run('transact', {
      commands: [{ type: 'insertCells', sheetId: sheet.sheetId, range: selected.address, shift }]
    });
  };
  // A link lands on the active cell (the cell the menu was opened for); the
  // command is available whenever the engine can write one and the cell is not
  // locked. The menu shows 编辑链接 when that cell already carries one.
  const linkDisabled = locked || !commands.includes('setHyperlink');
  const linkCell = activeCell;
  const linkCurrent = linkDisabled ? undefined : cells.get(linkCell)?.hyperlink;
  const linkOption =
    linkDisabled || !onHyperlink
      ? undefined
      : { edit: onHyperlink, cell: linkCell, current: linkCurrent };
  const deleteRowsDisabled = locked || !selected || !commands.includes('deleteRows');
  const deleteRows = ({ at, count }: { at: number; count: number }) => {
    if (deleteRowsDisabled) return;
    void session.run('transact', {
      commands: [{ type: 'deleteRows', sheetId: sheet.sheetId, atRow: at, count }]
    });
  };
  const deleteColumnsDisabled = locked || !selected || !commands.includes('deleteColumns');
  const deleteColumns = ({ at, count }: { at: number; count: number }) => {
    if (deleteColumnsDisabled) return;
    void session.run('transact', {
      commands: [{ type: 'deleteColumns', sheetId: sheet.sheetId, atCol: at, count }]
    });
  };
  const runResize = (kind: SheetResizeKind) => {
    if (!selected || resizeDisabled(kind)) return;
    if (kind === 'row' || kind === 'column') {
      setResize(kind);
      return;
    }
    if (kind === 'defaultWidth') {
      void session.run('transact', {
        commands: Array.from({ length: selected.right - selected.left + 1 }, (_, index) => ({
          type: 'setColumnWidth' as const,
          sheetId: sheet.sheetId,
          column: sheetColumnName(selected.left + index),
          width: 8.43
        }))
      });
      return;
    }
    // Automatic sizing must measure the formatting currently visible in the editor,
    // including wrap/font changes that have not yet been saved.
    const measuredCells = new Map(
      [...cells].map(([address, cell]) => [
        address,
        {
          ...cell,
          format: { ...cell.format }
        }
      ])
    );
    for (const command of Object.values(session.staged ?? {}).flat()) {
      if (command.sheetId !== sheet.sheetId) continue;
      if (command.type === 'setCellStyle') {
        const cell = measuredCells.get(String(command.cell));
        if (cell) Object.assign(cell.format, command);
      } else if (command.type === 'setRangeStyle') {
        const area = sheetRange(String(command.range));
        if (!area) continue;
        for (let row = area.top; row <= area.bottom; row++)
          for (let column = area.left; column <= area.right; column++) {
            const cell = measuredCells.get(`${sheetColumnName(column)}${row}`);
            if (cell) Object.assign(cell.format, command.style);
          }
      }
    }
    const batch: OfficeCommand[] = [];
    const wantsWidth = kind !== 'autoHeight' && commands.includes('setColumnWidth');
    const wantsHeight = kind !== 'autoWidth' && commands.includes('setRowHeight');
    const editor = toolbarRef.current?.closest('.office-grid-editor');
    const measureWidth = (text: string, address: string): number | undefined => {
      const input = editor?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[data-cell="${address}"]`
      );
      if (!input) return;
      const css = getComputedStyle(input);
      const probe = document.createElement('span');
      Object.assign(probe.style, {
        position: 'fixed',
        visibility: 'hidden',
        whiteSpace: 'pre',
        font: css.font,
        fontFamily: css.fontFamily,
        fontSize: css.fontSize,
        fontWeight: css.fontWeight,
        fontStyle: css.fontStyle,
        letterSpacing: css.letterSpacing
      });
      probe.textContent = text;
      document.body.append(probe);
      const pixels = probe.getBoundingClientRect().width;
      probe.remove();
      // Column widths use seven pixels per unit. The sizing helper adds two
      // units of padding for the input inset, borders and rounding.
      return pixels > 0 ? pixels / 7 : undefined;
    };
    const widths = wantsWidth ? sheetAutoColumnWidths(measuredCells, selected, measureWidth) : [];
    for (const { column, width } of widths)
      batch.push({ type: 'setColumnWidth', sheetId: sheet.sheetId, column, width });
    // 自动调整先算列宽，行高再按算好的宽度折行，避免用旧宽度量出多余行数。
    const measured = { ...(sheet.columnWidths ?? {}) };
    for (const { column, width } of widths) measured[column] = width;
    if (wantsHeight) {
      for (const { row, height } of sheetAutoRowHeights(
        measuredCells,
        selected,
        measured,
        sheet.defaultRowHeight
      )) {
        if (sheet.rowHeights?.[row] !== height)
          batch.push({ type: 'setRowHeight', sheetId: sheet.sheetId, row, height });
      }
    }
    if (!batch.length) return;
    void session.run('transact', { commands: batch });
  };
  // Sorting rewrites every selected cell, so it stays unavailable whenever part
  // of the selection falls outside the loaded area; the reorder would otherwise
  // store the unloaded cells back as blanks.
  const loadedArea = loadedRange ? sheetReferenceRange(loadedRange) : undefined;
  const sortUnloaded = Boolean(
    selected &&
    (!loadedArea ||
      selected.top < loadedArea.top ||
      selected.left < loadedArea.left ||
      selected.bottom > loadedArea.bottom ||
      selected.right > loadedArea.right)
  );
  const sortOptionDisabled =
    locked ||
    !selected ||
    sortUnloaded ||
    selected.top === selected.bottom ||
    !commands.includes('reorderRangeRows');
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
      sortColumn,
      loadedRange
    );
    if (!sorted) return;
    void session.run('transact', { commands: [sorted.command] });
  };
  const dedupeDisabled =
    locked ||
    !selected ||
    sortUnloaded ||
    selected.top === selected.bottom ||
    !commands.includes('deleteRows');
  const dedupe = () => {
    if (!selected || dedupeDisabled) return;
    const result = sheetDedupeRows(
      cells,
      sheet.sheetId,
      selected.address,
      sortHasHeader,
      loadedRange
    );
    if (!result || !result.commands.length) return;
    void session.run('transact', { commands: result.commands });
  };
  // A chart needs at least a 2×2 block: a category column plus one value column.
  const chartDisabled = Boolean(
    locked ||
    !selected ||
    !commands.includes('insertChart') ||
    selected.top === selected.bottom ||
    selected.left === selected.right
  );
  const insertChart = (chartType: SheetChartType, showValues = false) => {
    const radial = chartType === 'pie' || chartType === 'doughnut';
    if (chartDisabled || !selected || (radial && selected.right - selected.left !== 1)) return;
    void session.run('transact', {
      commands: [
        {
          type: 'insertChart',
          sheetId: sheet.sheetId,
          range: selected.address,
          chartType,
          ...(showValues ? { showValues: true } : {})
        }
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
  // Grouping writes outlineLevel on the selected rows/columns; level 0 removes it.
  const outlineRows = commands.includes('setRowOutline');
  const outlineColumns = commands.includes('setColumnOutline');
  const outlineDisabled = locked || !selected || (!outlineRows && !outlineColumns);
  const outlineSelection = (kind: 'row' | 'column', level: number) => {
    if (outlineDisabled || !selected) return;
    if (kind === 'row' && !outlineRows) return;
    if (kind === 'column' && !outlineColumns) return;
    const command: OfficeCommand =
      kind === 'row'
        ? {
            type: 'setRowOutline',
            sheetId: sheet.sheetId,
            row: `${selected.top}:${selected.bottom}`,
            level
          }
        : {
            type: 'setColumnOutline',
            sheetId: sheet.sheetId,
            column: `${sheetColumnName(selected.left)}:${sheetColumnName(selected.right)}`,
            level
          };
    void session.run('transact', { commands: [command] });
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
      command: 'reorderRangeRows',
      sort: true as const,
      label: interfaceCopy('按选区首列升序排序'),
      icon: ArrowDownAZ,
      run: () => sort(false)
    },
    {
      command: 'reorderRangeRows',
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
          : [
              {
                // The engine reserves the last row for totals, so it needs a
                // header plus at least one data row above it.
                key: 'table-style:totals',
                label: interfaceCopy('创建带汇总行的表格'),
                disabled: tableDisabled || !selected || selected.bottom - selected.top + 1 < 3,
                onClick: () => {
                  if (tableDisabled || !selected || selected.bottom - selected.top + 1 < 3) return;
                  void session.run('transact', {
                    commands: [
                      {
                        type: 'setTable',
                        sheetId: sheet.sheetId,
                        range: selected.address,
                        styleName: SHEET_TABLE_STYLES[0],
                        totalsRow: true
                      }
                    ]
                  });
                }
              }
            ])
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
      decreaseIndentAction={decreaseIndentAction}
      increaseIndentAction={increaseIndentAction}
      lockedAction={lockedAction}
      formulaHiddenAction={formulaHiddenAction}
      tableStyleAction={tableStyleAction}
      numberFormatAction={numberFormatAction}
      textRotationAction={textRotationAction}
      percentAction={percentAction}
      thousandsAction={thousandsAction}
      increaseDecimalAction={increaseDecimalAction}
      decreaseDecimalAction={decreaseDecimalAction}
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
                  chartDisabled ? undefined : insertChart,
                  chartDisabled
                    ? undefined
                    : { showValues: chartShowValues, onToggleShowValues: setChartShowValues },
                  insertRowsDisabled ? undefined : insertRows,
                  insertColumnsDisabled ? undefined : insertColumns,
                  linkOption,
                  insertCellsDisabled ? undefined : insertCells
                )
              },
              {
                key: 'delete',
                label: interfaceCopy('删除'),
                children: officeSheetDeleteItems(
                  range,
                  deleteRowsDisabled ? undefined : deleteRows,
                  deleteColumnsDisabled ? undefined : deleteColumns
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
                    key: 'dedupe',
                    label: interfaceCopy('删除重复项'),
                    disabled: dedupeDisabled,
                    onClick: dedupe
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
                  {
                    key: 'conditional-format',
                    label: interfaceCopy('条件格式'),
                    disabled: !onConditionalFormat || !selected,
                    onClick: () => onConditionalFormat?.()
                  },
                  {
                    key: 'data-validation',
                    label: interfaceCopy('数据验证'),
                    disabled: !onDataValidation || !selected,
                    onClick: () => onDataValidation?.()
                  },
                  {
                    key: 'dropdown',
                    label: interfaceCopy('下拉选项'),
                    disabled: !onDataValidation || !selected,
                    onClick: () => onDataValidation?.()
                  }
                ]
              },
              {
                key: 'formula',
                label: interfaceCopy('公式'),
                children: officeSheetFormulaItems(
                  insertFunction,
                  formulaDisabled,
                  onNameManager
                    ? {
                        open: onNameManager,
                        disabled: locked || !commands.includes('setDefinedName')
                      }
                    : undefined,
                  onCalcMode
                    ? {
                        current: calcMode ?? 'auto',
                        set: onCalcMode,
                        disabled: locked || !commands.includes('setCalcMode')
                      }
                    : undefined,
                  onQuickName
                    ? {
                        open: onQuickName,
                        disabled: locked || !selected || !commands.includes('setDefinedName')
                      }
                    : undefined,
                  onFunctionLibrary
                    ? {
                        open: onFunctionLibrary,
                        disabled: locked || !commands.includes('setCellFormula')
                      }
                    : undefined
                )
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
                  {
                    gridlines,
                    onToggleGridlines,
                    dark,
                    onToggleDark,
                    themeMode,
                    onSetThemeMode,
                    invert,
                    onToggleInvert
                  },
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
                    : undefined,
                  { enabled: filterEnabled, onToggle: toggleFilter, disabled: filterDisabled },
                  commands.includes('setPageOrientation')
                    ? {
                        orientation: sheet.pageOrientation,
                        disabled: locked,
                        onSet: (orientation) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setPageOrientation', sheetId: sheet.sheetId, orientation }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPaperSize')
                    ? {
                        current: sheet.paperSize,
                        disabled: locked,
                        onSet: (paperSize) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPaperSize', sheetId: sheet.sheetId, paperSize }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageMargins')
                    ? {
                        current: sheet.pageMargins
                          ? sheetPageMarginPreset(sheet.pageMargins)
                          : undefined,
                        disabled: locked,
                        onSet: (preset) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageMargins', sheetId: sheet.sheetId, preset }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageMarginsHeaderFooter')
                    ? {
                        header: sheet.pageMargins?.header,
                        footer: sheet.pageMargins?.footer,
                        disabled: locked,
                        onSet: (change) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setPageMarginsHeaderFooter',
                                sheetId: sheet.sheetId,
                                ...change
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPrintOptions')
                    ? {
                        gridLines: sheet.printOptions?.gridLines,
                        headings: sheet.printOptions?.headings,
                        horizontalCentered: sheet.printOptions?.horizontalCentered,
                        verticalCentered: sheet.printOptions?.verticalCentered,
                        leftToRight: sheet.printOptions?.leftToRight,
                        disabled: locked,
                        onToggle: (patch) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setPrintOptions', sheetId: sheet.sheetId, ...patch }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPageScale')
                    ? {
                        current: sheet.pageScale,
                        disabled: locked,
                        onSet: (scale) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageScale', sheetId: sheet.sheetId, scale }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageBlackAndWhite')
                    ? {
                        blackAndWhite: sheet.printBlackAndWhite,
                        disabled: locked,
                        onToggle: (blackAndWhite) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setPageBlackAndWhite',
                                sheetId: sheet.sheetId,
                                blackAndWhite
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPageCopies')
                    ? {
                        current: sheet.printCopies,
                        disabled: locked,
                        onSet: (copies) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageCopies', sheetId: sheet.sheetId, copies }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageDraft')
                    ? {
                        draft: sheet.printDraft,
                        disabled: locked,
                        onToggle: (draft) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageDraft', sheetId: sheet.sheetId, draft }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageCellComments')
                    ? {
                        current: sheet.printCellComments,
                        disabled: locked,
                        onSet: (cellComments) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setPageCellComments', sheetId: sheet.sheetId, cellComments }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPageErrors')
                    ? {
                        current: sheet.printErrors,
                        disabled: locked,
                        onSet: (errors) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageErrors', sheetId: sheet.sheetId, errors }]
                          })
                      }
                    : undefined,
                  commands.includes('setHeaderFooterOddEven')
                    ? {
                        differentOddEven: sheet.printDifferentOddEven,
                        disabled: locked,
                        onToggle: (differentOddEven) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setHeaderFooterOddEven',
                                sheetId: sheet.sheetId,
                                differentOddEven
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetPageBreakZoom')
                    ? {
                        current: sheet.pageBreakZoom,
                        disabled: locked,
                        onSet: (zoom) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetPageBreakZoom', sheetId: sheet.sheetId, zoom }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetPageLayoutZoom')
                    ? {
                        current: sheet.zoomScalePageLayoutView,
                        disabled: locked,
                        onSet: (zoomScale) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetPageLayoutZoom', sheetId: sheet.sheetId, zoomScale }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetNormalZoom')
                    ? {
                        current: sheet.zoomScaleNormalView,
                        disabled: locked,
                        onSet: (zoomScale) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetNormalZoom', sheetId: sheet.sheetId, zoomScale }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetRuler')
                    ? {
                        show: sheet.showRuler,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetRuler', sheetId: sheet.sheetId, show }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetZoomToFit')
                    ? {
                        fit: sheet.zoomToFit,
                        disabled: locked,
                        onSet: (fit) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetZoomToFit', sheetId: sheet.sheetId, fit }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetWhitespace')
                    ? {
                        hide: sheet.hideWhitespace,
                        disabled: locked,
                        onSet: (hide) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetWhitespace', sheetId: sheet.sheetId, hide }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetViewMode')
                    ? {
                        current: sheet.viewMode,
                        disabled: locked,
                        onSet: (mode) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetViewMode', sheetId: sheet.sheetId, mode }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetOutlineSymbols')
                    ? {
                        show: sheet.outlineSymbols,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetOutlineSymbols', sheetId: sheet.sheetId, show }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetRightToLeft')
                    ? {
                        value: sheet.rightToLeft,
                        disabled: locked,
                        onSet: (rightToLeft) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetRightToLeft', sheetId: sheet.sheetId, rightToLeft }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setShowFormulas')
                    ? {
                        show: sheet.showFormulas,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [{ type: 'setShowFormulas', sheetId: sheet.sheetId, show }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetHeaders')
                    ? {
                        show: sheet.showRowColHeaders,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetHeaders', sheetId: sheet.sheetId, show }]
                          })
                      }
                    : undefined,
                  commands.includes('setShowZeros')
                    ? {
                        show: sheet.showZeros,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [{ type: 'setShowZeros', sheetId: sheet.sheetId, show }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetZoom')
                    ? {
                        current: sheet.zoomScale,
                        disabled: locked,
                        onSet: (zoomScale) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetZoom', sheetId: sheet.sheetId, zoomScale }]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetGridlines')
                    ? {
                        show: sheet.showGridLines,
                        disabled: locked,
                        onSet: (show) =>
                          void session.run('transact', {
                            commands: [{ type: 'setSheetGridlines', sheetId: sheet.sheetId, show }]
                          })
                      }
                    : undefined,
                  commands.includes('setFirstPageNumber')
                    ? {
                        current: sheet.firstPageNumber,
                        disabled: locked,
                        onSet: (firstPageNumber) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setFirstPageNumber',
                                sheetId: sheet.sheetId,
                                firstPageNumber
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPageOrder')
                    ? {
                        current: sheet.pageOrder,
                        disabled: locked,
                        onSet: (order) =>
                          void session.run('transact', {
                            commands: [{ type: 'setPageOrder', sheetId: sheet.sheetId, order }]
                          })
                      }
                    : undefined,
                  commands.includes('setPageFit')
                    ? {
                        current: sheet.pageFit,
                        disabled: locked,
                        onSet: (fit) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setPageFit',
                                sheetId: sheet.sheetId,
                                width: fit.width,
                                height: fit.height
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setColumnPageBreak')
                    ? (() => {
                        const area = sheetReferenceRange(range) ?? sheetReferenceRange(activeCell);
                        const column = area?.left;
                        if (column === undefined) return undefined;
                        const active = (sheet.columnPageBreaks ?? []).includes(column);
                        return {
                          active,
                          disabled: locked,
                          onToggle: () =>
                            void session.run('transact', {
                              commands: [
                                {
                                  type: 'setColumnPageBreak',
                                  sheetId: sheet.sheetId,
                                  columns: [column],
                                  enabled: !active
                                }
                              ]
                            })
                        };
                      })()
                    : undefined,
                  commands.includes('setRowPageBreak')
                    ? (() => {
                        const area = sheetReferenceRange(range) ?? sheetReferenceRange(activeCell);
                        const row = area?.top;
                        if (row === undefined) return undefined;
                        const active = (sheet.rowPageBreaks ?? []).includes(row);
                        return {
                          active,
                          disabled: locked,
                          onToggle: () =>
                            void session.run('transact', {
                              commands: [
                                {
                                  type: 'setRowPageBreak',
                                  sheetId: sheet.sheetId,
                                  rows: [row],
                                  enabled: !active
                                }
                              ]
                            })
                        };
                      })()
                    : undefined,
                  commands.includes('setPrintHeaderFooter')
                    ? {
                        current: sheet.printHeaderFooter,
                        disabled: locked,
                        onSet: (change) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setPrintHeaderFooter', sheetId: sheet.sheetId, ...change }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setHeaderFooterFirstPage')
                    ? {
                        differentFirst: sheet.printDifferentFirst,
                        disabled: locked,
                        onToggle: (differentFirst) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setHeaderFooterFirstPage',
                                sheetId: sheet.sheetId,
                                differentFirst
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setHeaderFooterScaleWithDoc')
                    ? {
                        scaleWithDoc: sheet.printHeaderScalesWithDoc,
                        disabled: locked,
                        onToggle: (scaleWithDoc) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setHeaderFooterScaleWithDoc',
                                sheetId: sheet.sheetId,
                                scaleWithDoc
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setHeaderFooterAlignWithMargins')
                    ? {
                        alignWithMargins: sheet.printHeaderAlignWithMargins,
                        disabled: locked,
                        onToggle: (alignWithMargins) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setHeaderFooterAlignWithMargins',
                                sheetId: sheet.sheetId,
                                alignWithMargins
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetAutoPageBreaks')
                    ? {
                        value: sheet.autoPageBreaks,
                        disabled: locked,
                        onToggle: (autoPageBreaks) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setSheetAutoPageBreaks',
                                sheetId: sheet.sheetId,
                                autoPageBreaks
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setSheetZeroHeight')
                    ? {
                        value: sheet.zeroHeight,
                        disabled: locked,
                        onToggle: (zeroHeight) =>
                          void session.run('transact', {
                            commands: [
                              { type: 'setSheetZeroHeight', sheetId: sheet.sheetId, zeroHeight }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setOutlineSummaryBelow')
                    ? {
                        summaryBelow: sheet.outlineSummaryBelow,
                        disabled: locked,
                        onToggle: (summaryBelow) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setOutlineSummaryBelow',
                                sheetId: sheet.sheetId,
                                summaryBelow
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setOutlineSummaryRight')
                    ? {
                        summaryRight: sheet.outlineSummaryRight,
                        disabled: locked,
                        onToggle: (summaryRight) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setOutlineSummaryRight',
                                sheetId: sheet.sheetId,
                                summaryRight
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPrintTitles')
                    ? {
                        rows: sheet.printTitles?.rows,
                        columns: sheet.printTitles?.columns,
                        disabled: locked,
                        onSet: (titles) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setPrintTitles',
                                sheetId: sheet.sheetId,
                                ...titles
                              }
                            ]
                          })
                      }
                    : undefined,
                  commands.includes('setPrintArea')
                    ? {
                        current: sheet.printArea,
                        selection: selected?.address,
                        disabled: locked,
                        onSet: (printAreaRange) =>
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setPrintArea',
                                sheetId: sheet.sheetId,
                                range: printAreaRange
                              }
                            ]
                          }),
                        onClear: () =>
                          void session.run('transact', {
                            commands: [{ type: 'setPrintArea', sheetId: sheet.sheetId, range: '' }]
                          })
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
          chartOptions={
            chartDisabled
              ? undefined
              : { showValues: chartShowValues, onToggleShowValues: setChartShowValues }
          }
          insertRows={insertRowsDisabled ? undefined : insertRows}
          insertColumns={insertColumnsDisabled ? undefined : insertColumns}
          link={linkOption}
          insertCells={insertCellsDisabled ? undefined : insertCells}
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
                  items={officeSheetQuickDataItems(
                    range,
                    { run: splitColumn, disabled: splitDisabled },
                    { run: outlineSelection, disabled: outlineDisabled },
                    { validation: onDataValidation, conditionalFormat: onConditionalFormat }
                  )}
                />
                {onPrint ? (
                  <TextButton
                    type="text"
                    size="small"
                    aria-label={interfaceCopy('打印')}
                    onClick={onPrint}
                  >
                    <Printer size={15} aria-hidden />
                  </TextButton>
                ) : (
                  <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} compact />
                )}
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
  insertChart,
  chartOptions,
  insertRows,
  insertColumns,
  link,
  insertCells
}: {
  range: string;
  insertChart?: (chartType: SheetChartType, showValues: boolean) => void;
  chartOptions?: { showValues: boolean; onToggleShowValues: (next: boolean) => void };
  insertRows?: (edit: { at: number; count: number }) => void;
  insertColumns?: (edit: { at: number; count: number }) => void;
  link?: { edit: (cell: string) => void; cell?: string; current?: string };
  insertCells?: (shift: 'right' | 'down') => void;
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
        items: officeSheetInsertItems(
          range,
          true,
          insertChart,
          chartOptions,
          insertRows,
          insertColumns,
          link,
          insertCells
        ),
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
