import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Input, Modal } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';
import { sheetColumnName } from './officeSheetEditing';

/** Mirrors the engine's validDefinedName: a letter/underscore/backslash start,
 *  then letters, digits, periods and underscores; never a cell reference. */
function validName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= 255 &&
    /^[\p{L}_\\][\p{L}\p{N}_.\\]*$/u.test(name) &&
    !/^[A-Za-z]{1,3}[1-9][0-9]{0,6}$/.test(name) &&
    !/^R\d*C\d*$/i.test(name)
  );
}

/** The selected range as an absolute sheet-qualified reference
 *  (`'Sheet1'!$A$1:$B$2`), the shape Excel writes for a defined name. */
export function quickNameReference(
  sheetName: string,
  range: { top: number; bottom: number; left: number; right: number }
): string {
  const absolute = (row: number, column: number) => `$${sheetColumnName(column)}$${row}`;
  const start = absolute(range.top, range.left);
  const end = absolute(range.bottom, range.right);
  return `'${sheetName.replaceAll("'", "''")}'!${start}:${end}`;
}

/** Name the current selection as a workbook-global defined name (快速创建),
 *  prefilled from the range so the reader only types the name. */
export function OfficeSheetQuickNameDialog({
  session,
  sheetName,
  range,
  names,
  disabled = false,
  onClose
}: {
  session: OfficeSession;
  sheetName: string;
  range: { top: number; bottom: number; left: number; right: number };
  names: { name: string; refersTo: string }[];
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [name, setName] = useState('');
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const refersTo = quickNameReference(sheetName, range);
  const trimmed = name.trim();
  const collides =
    trimmed !== '' &&
    names.some(
      (item) => item.name.toLocaleUpperCase('en-US') === trimmed.toLocaleUpperCase('en-US')
    );
  const invalid = !validName(trimmed) || collides;
  const submit = () => {
    if (locked || invalid) return;
    void session.run('transact', {
      commands: [{ type: 'setDefinedName', name: trimmed, refersTo }]
    });
    onClose();
  };
  return (
    <Modal
      title={interfaceCopy('快速创建名称')}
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
            type="primary"
            disabled={locked || invalid}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={submit}
          >
            {interfaceCopy('创建')}
          </Button>
        </>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('名称')}</span>
          <Input
            aria-label={interfaceCopy('名称')}
            value={name}
            placeholder={interfaceCopy('例如：税率')}
            disabled={locked}
            onChange={(event) => setName(event.target.value)}
            onPressEnter={submit}
          />
        </label>
        <p className="office-sheet-size-target" role="status">
          <code>{refersTo}</code>
        </p>
        <p className="office-sheet-size-target" role="status">
          {collides
            ? interfaceCopy('名称已存在，请换一个')
            : !validName(trimmed) && trimmed !== ''
              ? interfaceCopy('名称需以字母、下划线或反斜杠开头，且不能与单元格地址相同')
              : interfaceCopy('名称指向当前选区，作用范围是整个工作簿')}
        </p>
      </div>
    </Modal>
  );
}
