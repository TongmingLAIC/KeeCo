import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Input, Modal } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';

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

/** Workbook-global defined names (名称管理器): list, add, edit and delete. Each
 *  change is a separate transact so one bad name never blocks the rest. */
export function OfficeSheetNameManagerDialog({
  session,
  names,
  disabled = false,
  onClose
}: {
  session: OfficeSession;
  names: { name: string; refersTo: string }[];
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [name, setName] = useState('');
  const [refersTo, setRefersTo] = useState('');
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  // Built-in `_xlnm.*` names (print area/titles, filter database, …) are managed
  // by their own commands, so the manager lists only the user's global names.
  const managed = names.filter((item) => !item.name.startsWith('_xlnm.'));
  const trimmedName = name.trim();
  const trimmedRefersTo = refersTo.trim();
  // A new name must not collide with an existing one; editing keeps its own key.
  const collides =
    editing === undefined &&
    managed.some((item) => item.name === trimmedName && trimmedName !== '');
  const invalid = !validName(trimmedName) || trimmedRefersTo === '' || collides;
  const submit = () => {
    if (locked || invalid) return;
    void session.run('transact', {
      commands: [{ type: 'setDefinedName', name: trimmedName, refersTo: trimmedRefersTo }]
    });
    setName('');
    setRefersTo('');
    setEditing(undefined);
  };
  const remove = (target: string) => {
    if (locked) return;
    void session.run('transact', {
      commands: [{ type: 'deleteDefinedName', name: target }]
    });
  };
  const edit = (item: { name: string; refersTo: string }) => {
    setName(item.name);
    setRefersTo(item.refersTo);
    setEditing(item.name);
  };
  return (
    <Modal
      title={interfaceCopy('名称管理器')}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <Button type="text" onClick={onClose}>
          {interfaceCopy('关闭')}
        </Button>
      }
    >
      <div className="office-sheet-size-dialog">
        {managed.length ? (
          <ul className="office-sheet-name-list" aria-label={interfaceCopy('已定义的名称')}>
            {managed.map((item) => (
              <li key={item.name} className="office-sheet-name-row">
                <span className="office-sheet-name-text">
                  <strong>{item.name}</strong>
                  <code>{item.refersTo}</code>
                </span>
                <Button type="text" size="small" disabled={locked} onClick={() => edit(item)}>
                  {interfaceCopy('编辑')}
                </Button>
                <Button
                  type="text"
                  size="small"
                  disabled={locked}
                  onClick={() => remove(item.name)}
                >
                  {interfaceCopy('删除')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="office-sheet-size-target" role="status">
            {interfaceCopy('还没有定义名称')}
          </p>
        )}
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('名称')}</span>
          <Input
            aria-label={interfaceCopy('名称')}
            value={name}
            placeholder={interfaceCopy('例如：税率')}
            disabled={locked}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('引用位置')}</span>
          <Input
            aria-label={interfaceCopy('引用位置')}
            value={refersTo}
            placeholder={interfaceCopy('例如：Sheet1!$A$1:$B$2 或 SUM(...)')}
            disabled={locked}
            onChange={(event) => setRefersTo(event.target.value)}
          />
        </label>
        <p className="office-sheet-size-target" role="status">
          {collides
            ? interfaceCopy('名称已存在，请换一个')
            : !validName(trimmedName) && trimmedName !== ''
              ? interfaceCopy('名称需以字母、下划线或反斜杠开头，且不能与单元格地址相同')
              : interfaceCopy('名称用于公式和引用，作用范围是整个工作簿')}
        </p>
        <div className="office-sheet-name-actions">
          {editing !== undefined ? (
            <Button
              type="text"
              disabled={locked}
              onClick={() => {
                setName('');
                setRefersTo('');
                setEditing(undefined);
              }}
            >
              {interfaceCopy('取消编辑')}
            </Button>
          ) : null}
          <Button
            type="primary"
            disabled={locked || invalid}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={submit}
          >
            {editing !== undefined ? interfaceCopy('保存修改') : interfaceCopy('添加')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
