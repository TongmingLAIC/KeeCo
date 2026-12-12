import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Checkbox, Popover } from '@keeco/components/basic';
import { Filter } from 'lucide-react';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetColumnName, sheetRange } from './officeSheetEditing';

/** The distinct display values in one auto-filter column's data rows, in the
 *  order they first appear, with an empty string standing for the (空白) entry.
 *  The header row itself is skipped; the value comes from `displayValue` so a
 *  formatted number matches what the sheet shows. */
export function filterColumnValues(
  sheet: Pick<XlsxSheet, 'cells' | 'autoFilter'> | undefined,
  column: number
): string[] {
  const bounds = sheet?.autoFilter ? sheetRange(sheet.autoFilter) : undefined;
  if (!sheet || !bounds) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  for (const cell of sheet.cells) {
    const position = sheetRange(cell.cell);
    if (!position || position.left !== column || position.top <= bounds.top) continue;
    const value = cell.displayValue ?? cell.value;
    if (seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  return values.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

/** One column header's filter dropdown. It only appears when the sheet already
 *  has an auto filter and the header row holds this column. Checking values and
 *  applying writes `setFilterColumn`; an empty selection clears just this
 *  column, distinct from turning the whole filter off. */
export function OfficeSheetFilterMenu({
  sheet,
  column,
  bounds,
  current,
  disabled,
  onApply
}: {
  sheet: XlsxSheet;
  /** Zero-based absolute column index of this header. */
  column: number;
  /** The auto-filter bounds; the header row is `bounds.top`. */
  bounds: { top: number };
  /** The column's current accepted values, or undefined when unfiltered. */
  current?: string[];
  disabled: boolean;
  onApply: (values: string[]) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const options = filterColumnValues(sheet, column);
  const [draft, setDraft] = useState<string[]>(current ?? options);
  const name = sheetColumnName(column);
  const reset = () => setDraft(current ?? [...options]);
  const allSelected = draft.length === options.length + (options.includes('') ? 0 : 1);
  return (
    <Popover
      trigger="click"
      destroyOnHidden
      placement="bottomLeft"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) reset();
      }}
      content={
        <div
          className="office-sheet-filter-menu"
          role="group"
          aria-label={interfaceCopy('筛选 {{v0}} 列', { v0: name })}
        >
          <div className="office-sheet-filter-actions">
            <Button
              type="text"
              size="small"
              disabled={allSelected}
              onClick={() => setDraft([...options, ''])}
            >
              {interfaceCopy('全选')}
            </Button>
            <Button type="text" size="small" onClick={() => setDraft([])}>
              {interfaceCopy('清除')}
            </Button>
          </div>
          <div
            className="office-sheet-filter-values"
            role="group"
            aria-label={interfaceCopy('可选值')}
          >
            {[...options, ''].map((value) => (
              <Checkbox
                key={value === '' ? '\u0000blank' : value}
                checked={draft.includes(value)}
                onChange={(event) =>
                  setDraft((previous) =>
                    event.target.checked
                      ? [...previous, value]
                      : previous.filter((item) => item !== value)
                  )
                }
              >
                {value === '' ? interfaceCopy('(空白)') : value}
              </Checkbox>
            ))}
          </div>
          <div className="office-sheet-filter-apply">
            <Button
              type="text"
              size="small"
              onClick={() => {
                setOpen(false);
                reset();
              }}
            >
              {interfaceCopy('取消')}
            </Button>
            <Button
              type="primary"
              size="small"
              onClick={() => {
                setOpen(false);
                onApply(draft);
              }}
            >
              {interfaceCopy('应用筛选')}
            </Button>
          </div>
        </div>
      }
    >
      <Button
        type="text"
        size="small"
        aria-label={interfaceCopy('筛选 {{v0}} 列', { v0: name })}
        aria-pressed={Boolean(current?.length)}
        title={
          disabled
            ? interfaceCopy('筛选 {{v0}} 列 · 请先启用筛选', { v0: name })
            : interfaceCopy('筛选 {{v0}} 列', { v0: name })
        }
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Filter size={11} aria-hidden />
      </Button>
    </Popover>
  );
}
