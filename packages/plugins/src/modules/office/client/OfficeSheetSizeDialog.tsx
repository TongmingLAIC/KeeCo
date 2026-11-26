import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';
import { sheetColumnName } from './officeSheetEditing';

const DEFAULT_COLUMN_WIDTH = 8.43;

/** Row heights and column widths are real xlsx commands; only the automatic fits need layout measurement. */
export function OfficeSheetSizeDialog({
  kind,
  sheetId,
  range,
  session,
  disabled = false,
  onClose
}: {
  kind: 'row' | 'column';
  sheetId: string;
  range: { top: number; bottom: number; left: number; right: number; address: string };
  session: OfficeSession;
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [value, setValue] = useState<number | null>(kind === 'row' ? 15 : DEFAULT_COLUMN_WIDTH);
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const title = kind === 'row' ? interfaceCopy('行高') : interfaceCopy('列宽');
  const apply = () => {
    if (locked) return;
    const commands =
      kind === 'row'
        ? rangeRows(range).map((row) => ({
            type: 'setRowHeight' as const,
            sheetId,
            row,
            height: value ?? 15
          }))
        : rangeColumns(range).map((column) => ({
            type: 'setColumnWidth' as const,
            sheetId,
            column,
            width: value ?? DEFAULT_COLUMN_WIDTH
          }));
    if (!commands.length) return;
    void session.run('transact', { commands });
    onClose();
  };
  return (
    <Modal
      title={title}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <>
          <Button type="text" onClick={onClose}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="text"
            disabled={locked || value === null}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={apply}
          >
            {interfaceCopy('确定')}
          </Button>
        </>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{title}</span>
          <InputNumber
            aria-label={title}
            size="small"
            min={0}
            max={kind === 'row' ? 409 : 255}
            step={kind === 'row' ? 1 : 0.25}
            value={value}
            onChange={(next) => setValue(typeof next === 'number' ? next : null)}
          />
        </label>
        <p className="office-sheet-size-target">
          {interfaceCopy('作用范围 · {{v0}}', { v0: range.address })}
        </p>
      </div>
    </Modal>
  );
}

function rangeRows(range: { top: number; bottom: number }): number[] {
  const rows: number[] = [];
  for (let row = range.top; row <= range.bottom; row += 1) rows.push(row);
  return rows;
}

function rangeColumns(range: { left: number; right: number }): string[] {
  const columns: string[] = [];
  for (let column = range.left; column <= range.right; column += 1)
    columns.push(sheetColumnName(column));
  return columns;
}
