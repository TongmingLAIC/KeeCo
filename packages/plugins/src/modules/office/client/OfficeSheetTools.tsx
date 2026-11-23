import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button as TextButton, Dropdown } from '@keeco/components/basic';
import {
  ArrowDownAZ,
  ArrowUpAZ,
  Sigma,
  TableCellsMerge,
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
import type { OfficeCommand, XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetColumnName, sheetRange } from './officeSheetEditing';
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
  sheetResizeDisabled,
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
  formatActions,
  clearFormatAction,
  alignmentAction,
  verticalAction,
  wrapAction,
  numberFormatAction,
  percentAction,
  thousandsAction
}: {
  formatActions?: ReactNode;
  clearFormatAction?: ReactNode;
  alignmentAction?: ReactNode;
  verticalAction?: ReactNode;
  wrapAction?: ReactNode;
  numberFormatAction?: ReactNode;
  percentAction?: ReactNode;
  thousandsAction?: ReactNode;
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
      command: 'sortRange',
      label: interfaceCopy('按选区首列升序排序'),
      icon: ArrowDownAZ,
      run: () => execute({ type: 'sortRange', sortColumn: 1, header: true, descending: false })
    },
    {
      command: 'sortRange',
      label: interfaceCopy('按选区首列降序排序'),
      icon: ArrowUpAZ,
      run: () => execute({ type: 'sortRange', sortColumn: 1, header: true, descending: true })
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
  const extended = (
    <OfficeSheetExtendedTools
      alignmentAction={alignmentAction}
      verticalAction={verticalAction}
      wrapAction={wrapAction}
      numberFormatAction={numberFormatAction}
      percentAction={percentAction}
      thousandsAction={thousandsAction}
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
                children: officeSheetInsertItems(range)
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
                    children: actions
                      .filter((action) => action.command === 'sortRange')
                      .map((action) => ({
                        key: action.label,
                        label: action.label,
                        disabled: locked || !multiple || !commands.includes(action.command),
                        onClick: action.run
                      }))
                  },
                  ...[
                    interfaceCopy('条件格式'),
                    interfaceCopy('分列'),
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
              { key: 'formula', label: interfaceCopy('公式'), children: officeSheetFormulaItems },
              {
                key: 'view',
                label: interfaceCopy('视图'),
                children: officeSheetViewItems(
                  activeCell,
                  freeze,
                  freezeDisabled,
                  setSelectedRowHeight,
                  rowHeightDisabled,
                  selected ? (kind) => setResize(kind) : undefined,
                  resizeDisabled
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
        <OfficeSuiteToolbar section="history" session={session} zoom={100} onZoom={() => {}} />
        <OfficePendingCommand label={interfaceCopy('格式刷')} icon={PaintRoller} compact />
        {clearFormatAction ?? (
          <OfficePendingCommand label={interfaceCopy('清除格式')} icon={Eraser} compact />
        )}
        <OfficeSheetInsertMenu range={range} />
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
                    ...actions
                      .filter((action) => action.command === 'sortRange')
                      .map((action, index) => ({
                        key: action.label,
                        label: index === 0 ? interfaceCopy('升序') : interfaceCopy('降序'),
                        title: interfaceCopy('{{v0}}，以首行为表头', { v0: action.label }),
                        disabled: locked || !multiple || !commands.includes(action.command),
                        onClick: action.run
                      })),
                    {
                      key: 'custom-sort',
                      label: interfaceCopy('自定义排序'),
                      disabled: true,
                      title: interfaceCopy('自定义排序 · 此功能暂未接入')
                    }
                  ]}
                />
                <span className="office-sheet-split-command">
                  {commandButton(actions[4]!)}
                  <OfficeSheetMenuButton
                    label={interfaceCopy('求和更多选项')}
                    items={officeSheetCommonFunctionItems}
                  />
                </span>
                <OfficeSheetMenuButton
                  label={interfaceCopy('数据')}
                  icon={ListFilter}
                  items={officeSheetQuickDataItems(range)}
                />
                <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} compact />
              </div>
            </div>
          </OfficeToolbarPopover>
        </div>
        <OfficePendingCommand label={interfaceCopy('查找和替换')} icon={Search} compact />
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

function OfficeSheetInsertMenu({ range }: { range: string }) {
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
        items: officeSheetInsertItems(range, true),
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
