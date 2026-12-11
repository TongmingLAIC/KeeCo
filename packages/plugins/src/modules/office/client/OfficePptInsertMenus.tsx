import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Popover, Tooltip } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { ChartColumn, ChevronDown, LayoutTemplate, Table2, Type, ArrowDownAZ } from 'lucide-react';
import { OfficeChartComposer, type OfficeChartDraft } from './OfficeChartComposer';

export function OfficePptTextBoxTools({
  disabled,
  onInsert,
  onInsertVertical
}: {
  disabled: boolean;
  onInsert: (vert?: 'vert') => void;
  onInsert: () => void;
  /** Insert a 竖排文本框; absent keeps it as a roadmap item. */
  onInsertVertical?: () => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <div className="office-ppt-textbox-split">
      <Button
        type="text"
        disabled={disabled}
        aria-label={interfaceCopy('插入文本框')}
        title={interfaceCopy('插入文本框')}
        onClick={() => onInsert()}
      >
        <Type size={18} aria-hidden />
        <span>{interfaceCopy('文本框')}</span>
      </Button>
      <Popover
        destroyOnHidden
        trigger="click"
        placement="bottomLeft"
        open={open}
        onOpenChange={setOpen}
        content={
          <div
            className="office-ppt-settings-menu"
            role="group"
            aria-label={interfaceCopy('文本框方向')}
          >
            <Button
              type="text"
              disabled={disabled}
              onClick={() => {
                onInsert();
                setOpen(false);
              }}
            >
              <Type size={15} aria-hidden />
              {interfaceCopy('横排文本框')}
            </Button>
            <Button
              type="text"
              disabled={disabled}
              onClick={() => {
                onInsert('vert');
                setOpen(false);
              }}
            >
              <ArrowDownAZ size={15} aria-hidden />
              {interfaceCopy('竖排文本框')}
            </Button>
            {onInsertVertical ? (
              <Button
                type="text"
                disabled={disabled}
                onClick={() => {
                  onInsertVertical();
                  setOpen(false);
                }}
              >
                <ArrowDownAZ size={15} aria-hidden />
                {interfaceCopy('竖排文本框')}
              </Button>
            ) : (
              <OfficePendingCommand label={interfaceCopy('竖排文本框')} icon={ArrowDownAZ} />
            )}
          </div>
        }
      >
        <Button
          type="text"
          size="small"
          className="office-ppt-split-arrow"
          aria-label={interfaceCopy('文本框更多选项')}
          aria-expanded={open}
          onMouseDown={(event) => event.preventDefault()}
        >
          <ChevronDown size={10} aria-hidden />
        </Button>
      </Popover>
    </div>
  );
}

export function OfficePptChartMenu({
  inline = false,
  disabled = false,
  onInsert
}: {
  inline?: boolean;
  disabled?: boolean;
  onInsert?: (draft: OfficeChartDraft) => void;
}) {
  useInterfaceLanguage();
  return (
    <OfficeChartComposer disabled={disabled || !onInsert} onSubmit={onInsert ?? (() => {})}>
      {(open) => (
        <Button
          type="text"
          className={inline ? 'office-ppt-insert-inline' : 'office-ppt-command'}
          aria-label={interfaceCopy('图表')}
          aria-expanded={open}
          disabled={disabled || !onInsert}
          onMouseDown={(event) => event.preventDefault()}
        >
          <ChartColumn size={inline ? 15 : 18} aria-hidden />
          <span>{interfaceCopy('图表')}</span>
          <ChevronDown
            className={inline ? undefined : 'office-ppt-command-arrow'}
            size={10}
            aria-hidden
          />
        </Button>
      )}
    </OfficeChartComposer>
  );
}

const TABLE_MAX_ROWS = 30;
const TABLE_MAX_COLUMNS = 10;

export function OfficePptTableMenu({
  inline = false,
  disabled = false,
  onInsert
}: {
  inline?: boolean;
  disabled?: boolean;
  onInsert?: (rows: number, columns: number) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<number>();
  const [custom, setCustom] = useState(false);
  const [customRows, setCustomRows] = useState('3');
  const [customColumns, setCustomColumns] = useState('3');
  const trigger = useRef<HTMLButtonElement>(null);
  const row = preview === undefined ? 0 : Math.floor(preview / 10) + 1;
  const column = preview === undefined ? 0 : (preview % 10) + 1;
  const insert = (rows: number, columns: number) => {
    if (!onInsert) return;
    onInsert(rows, columns);
    setOpen(false);
    setPreview(undefined);
    setCustom(false);
    // destroyOnHidden unmounts the focused grid button; without this the
    // keyboard focus would fall back to <body> and lose the toolbar context.
    trigger.current?.focus();
  };
  // Keep the raw strings: coercing every keystroke with Number() would snap a
  // cleared field to 0 and rewrite intermediate typing ("1" before "12") in place.
  const countWithin = (value: string, max: number) =>
    /^\d+$/u.test(value) && Number(value) >= 1 && Number(value) <= max;
  const customValid =
    countWithin(customRows, TABLE_MAX_ROWS) && countWithin(customColumns, TABLE_MAX_COLUMNS);
  return (
    <Popover
      destroyOnHidden
      trigger="click"
      placement="bottomLeft"
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setPreview(undefined);
        if (!value) setCustom(false);
      }}
      content={
        <div
          className="office-ppt-table-menu"
          role="group"
          aria-label={interfaceCopy('插入表格选项')}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          <div className="office-ppt-table-label" aria-live="polite">
            {preview === undefined
              ? interfaceCopy('插入表格')
              : interfaceCopy('{{v0}} 列 × {{v1}} 行', { v0: column, v1: row })}
          </div>
          <div
            className="office-ppt-table-size-grid"
            role="group"
            aria-label={interfaceCopy('表格大小预览')}
            onMouseLeave={() => setPreview(undefined)}
          >
            {Array.from({ length: 80 }, (_, index) => {
              const cellRow = Math.floor(index / 10) + 1;
              const cellColumn = (index % 10) + 1;
              return (
                <span
                  key={index}
                  tabIndex={(preview ?? 0) === index ? 0 : -1}
                  aria-label={interfaceCopy('{{v0}} 列 {{v1}} 行', {
                    v0: cellColumn,
                    v1: cellRow
                  })}
                  className={
                    Math.floor(index / 10) < row && index % 10 < column ? 'is-previewed' : ''
                  }
                  onMouseEnter={() => setPreview(index)}
                  onFocus={() => setPreview(index)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'ArrowRight'
                        ? Math.min(index + 1, 79)
                        : event.key === 'ArrowLeft'
                          ? Math.max(index - 1, 0)
                          : event.key === 'ArrowDown'
                            ? Math.min(index + 10, 79)
                            : event.key === 'ArrowUp'
                              ? Math.max(index - 10, 0)
                              : event.key === 'Home'
                                ? 0
                                : event.key === 'End'
                                  ? 79
                                  : undefined;
                    if (next === undefined) return;
                    event.preventDefault();
                    (
                      event.currentTarget.parentElement?.children.item(next) as HTMLElement | null
                    )?.focus();
                  }}
                >
                  <Button
                    htmlType="button"
                    disabled={disabled || !onInsert}
                    aria-label={interfaceCopy('插入 {{v0}} 列 {{v1}} 行表格', {
                      v0: cellColumn,
                      v1: cellRow
                    })}
                    onClick={() => insert(cellRow, cellColumn)}
                  />
                </span>
              );
            })}
          </div>
          {custom ? (
            <div
              className="office-ppt-table-custom-row office-ppt-table-custom"
              role="group"
              aria-label={interfaceCopy('自定义行列数')}
            >
              <label>
                {interfaceCopy('行')}
                <TextInput
                  type="number"
                  aria-label={interfaceCopy('表格行数')}
                  min={1}
                  max={TABLE_MAX_ROWS}
                  value={customRows}
                  onChange={(event) => setCustomRows(event.target.value)}
                />
              </label>
              <label>
                {interfaceCopy('列')}
                <TextInput
                  type="number"
                  aria-label={interfaceCopy('表格列数')}
                  min={1}
                  max={TABLE_MAX_COLUMNS}
                  value={customColumns}
                  onChange={(event) => setCustomColumns(event.target.value)}
                />
              </label>
              <Button
                type="text"
                aria-label={interfaceCopy('插入自定义表格')}
                disabled={disabled || !onInsert || !customValid}
                onClick={() => customValid && insert(Number(customRows), Number(customColumns))}
              >
                {interfaceCopy('插入')}
              </Button>
            </div>
          ) : (
            <div className="office-ppt-table-custom-row">
              <Button
                type="text"
                aria-label={interfaceCopy('自定义行列数')}
                disabled={disabled || !onInsert}
                onClick={() => setCustom(true)}
              >
                {interfaceCopy('自定义行列数')}
              </Button>
            </div>
          )}
        </div>
      }
    >
      <Button
        ref={trigger}
        type="text"
        className={inline ? 'office-ppt-insert-inline' : 'office-ppt-command'}
        aria-label={interfaceCopy('表格')}
        aria-expanded={open}
        disabled={disabled || !onInsert}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Table2 size={inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('表格')}</span>
        <ChevronDown
          className={inline ? undefined : 'office-ppt-command-arrow'}
          size={10}
          aria-hidden
        />
      </Button>
    </Popover>
  );
}

/** Gallery of the deck's slide layouts; picking one inserts a new slide that
 * reuses that layout's real placeholders instead of a blank page. */
export function OfficePptTemplateMenu({
  inline = false,
  disabled = false,
  items,
  onInsert
}: {
  inline?: boolean;
  disabled?: boolean;
  items: { id: string; label: string }[];
  onInsert?: (layout: string) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const insert = (layout: string) => {
    if (!onInsert) return;
    onInsert(layout);
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <Popover
      destroyOnHidden
      trigger="click"
      placement="bottomLeft"
      open={open}
      onOpenChange={setOpen}
      content={
        <div
          className="office-ppt-template-menu"
          role="group"
          aria-label={interfaceCopy('模板页面选项')}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          <div className="office-ppt-template-label" aria-live="polite">
            {interfaceCopy('从模板新建')}
          </div>
          {items.length ? (
            <div
              className="office-ppt-template-grid"
              role="group"
              aria-label={interfaceCopy('版式')}
            >
              {items.map((item) => (
                <Button
                  key={item.id}
                  htmlType="button"
                  className="office-ppt-template-option"
                  disabled={disabled || !onInsert}
                  aria-label={interfaceCopy('从模板新建 {{v0}}', { v0: item.label })}
                  onClick={() => insert(item.id)}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          ) : (
            <p className="office-ppt-template-empty">{interfaceCopy('这份演示文稿没有可用版式')}</p>
          )}
        </div>
      }
    >
      <Button
        ref={trigger}
        type="text"
        className={inline ? 'office-ppt-insert-inline' : 'office-ppt-command'}
        aria-label={interfaceCopy('模板页面')}
        aria-expanded={open}
        disabled={disabled || !onInsert}
        onMouseDown={(event) => event.preventDefault()}
      >
        <LayoutTemplate size={inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('模板页面')}</span>
        <ChevronDown
          className={inline ? undefined : 'office-ppt-command-arrow'}
          size={10}
          aria-hidden
        />
      </Button>
    </Popover>
  );
}

/** Deck theme swatches. Each palette is a full enterprise theme, so picking one
 * applies applyTheme rather than only recoloring the current slide. */
export function OfficePptThemeGallery({
  disabled = false,
  themes,
  activeTheme,
  onApply
}: {
  disabled?: boolean;
  themes: { id: string; label: string; colors: string[] }[];
  activeTheme?: string;
  onApply?: (theme: string) => void;
}) {
  useInterfaceLanguage();
  return (
    <div className="office-ppt-palette-gallery" role="group" aria-label={interfaceCopy('配色预览')}>
      {themes.map((theme) => (
        <Tooltip
          key={theme.id}
          title={
            disabled || !onApply
              ? interfaceCopy('{{v0}} · 此功能暂未接入', { v0: theme.label })
              : theme.label
          }
        >
          <span tabIndex={0}>
            <Button
              type="text"
              disabled={disabled || !onApply}
              aria-label={interfaceCopy('应用配色 {{v0}}', { v0: theme.label })}
              aria-pressed={theme.id === activeTheme}
              onClick={() => onApply?.(theme.id)}
            >
              {theme.colors.map((color, index) => (
                <i key={index} style={{ background: `#${color}` }} aria-hidden />
              ))}
            </Button>
          </span>
        </Tooltip>
      ))}
    </div>
  );
}
