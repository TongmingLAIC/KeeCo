import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { OfficeCommand } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** A cell link target: an http(s)/mailto/file address or a `#` in-workbook
 *  jump. Mirrors the engine's validHyperlinkTarget so the dialog refuses what
 *  the command would reject. */
export function validSheetHyperlink(value: string): boolean {
  if (!value || [...value].length > 2083 || /\s/.test(value)) return false;
  if (value.startsWith('#')) return value.length > 1;
  return /^(?:https?:|mailto:|file:)/i.test(value);
}

export function OfficeSheetLinkDialog({
  session,
  sheetId,
  cell,
  current,
  onClose
}: {
  session: OfficeSession;
  sheetId: string;
  cell: string;
  current?: string;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [url, setUrl] = useState(current ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const addressInput = useRef<HTMLInputElement>(null);
  const locked = Boolean(
    saving || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const save = async (remove = false) => {
    if (locked) return;
    const target = url.trim();
    if (!remove && !validSheetHyperlink(target)) {
      setError(
        '请输入完整的 http://、https://、mailto: 地址，或以 # 开头的内部位置（如 #Sheet2!A1）。'
      );
      return;
    }
    const command: OfficeCommand = {
      type: 'setHyperlink',
      sheetId,
      cell,
      url: remove ? null : target
    };
    setSaving(true);
    setError('');
    const success = await session.run('transact', { commands: [command] });
    setSaving(false);
    if (success) onClose();
    else setError('链接未保存，请检查表格状态后重试。');
  };
  return (
    <Modal
      open
      title={current ? interfaceCopy('编辑链接') : interfaceCopy('插入链接')}
      overlaySize="compact"
      afterOpenChange={(open) => {
        if (open) addressInput.current?.focus();
      }}
      onCancel={() => onClose()}
      onOk={() => void save()}
      okText={interfaceCopy('应用')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      okButtonProps={{ disabled: locked }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-link-fields">
        <label>
          {interfaceCopy('链接地址')}
          <TextInput
            ref={addressInput}
            aria-label={interfaceCopy('链接地址')}
            placeholder="https://example.com"
            value={url}
            maxLength={2083}
            disabled={locked}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
        <div className="office-word-link-actions">
          {validSheetHyperlink(url.trim()) && !url.trim().startsWith('#') ? (
            <a href={url.trim()} target="_blank" rel="noopener noreferrer">
              {interfaceCopy('打开链接')}
            </a>
          ) : null}
          {current ? (
            <Button type="text" disabled={locked} onClick={() => void save(true)}>
              {interfaceCopy('移除链接')}
            </Button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
