import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Input, Modal } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';

const MAX_OPTIONS = 32;
const MAX_OPTION_LENGTH = 255;

/** Split the draft into dropdown options. Commas and line breaks both separate
 *  items, matching how Excel reads an inline list; a value therefore never
 *  contains a comma, which is what the engine's validation requires. */
function dropdownOptions(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Dropdown (list) validation over the selected range; also clears one. */
export function OfficeSheetDataValidationDialog({
  sheetId,
  range,
  session,
  disabled = false,
  onClose
}: {
  sheetId: string;
  range: { address: string };
  session: OfficeSession;
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [text, setText] = useState('');
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const options = dropdownOptions(text);
  const tooMany = options.length > MAX_OPTIONS;
  const tooLong = options.some((option) => [...option].length > MAX_OPTION_LENGTH);
  const invalid = !options.length || tooMany || tooLong;
  const apply = (kind: 'list' | 'none') => {
    if (locked) return;
    if (kind === 'list' && invalid) return;
    void session.run('transact', {
      commands: [
        {
          type: 'setDataValidation',
          sheetId,
          range: range.address,
          kind,
          ...(kind === 'list' ? { values: options } : {})
        }
      ]
    });
    onClose();
  };
  const hint = tooMany
    ? interfaceCopy('最多 {{v0}} 个选项', { v0: MAX_OPTIONS })
    : tooLong
      ? interfaceCopy('每个选项最多 {{v0}} 个字符', { v0: MAX_OPTION_LENGTH })
      : interfaceCopy('每行一个选项，或用逗号分隔');
  return (
    <Modal
      title={interfaceCopy('下拉选项')}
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
            disabled={locked}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={() => apply('none')}
          >
            {interfaceCopy('清除下拉')}
          </Button>
          <Button
            type="primary"
            disabled={locked || invalid}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={() => apply('list')}
          >
            {interfaceCopy('确定')}
          </Button>
        </>
      }
    >
      <div className="office-sheet-size-dialog">
        <label className="office-sheet-size-field">
          <span>{interfaceCopy('选项')}</span>
          <Input.TextArea
            aria-label={interfaceCopy('下拉选项')}
            value={text}
            autoSize={{ minRows: 4, maxRows: 8 }}
            placeholder={interfaceCopy('例如：是、否、待定')}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <p className="office-sheet-size-target" role="status">
          {hint}
        </p>
        <p className="office-sheet-size-target">
          {interfaceCopy('作用范围 · {{v0}}', { v0: range.address })}
        </p>
      </div>
    </Modal>
  );
}
