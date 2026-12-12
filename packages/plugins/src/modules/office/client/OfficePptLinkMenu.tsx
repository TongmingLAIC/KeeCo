import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TextInput } from '@keeco/components/basic/TextFields';
import { Link } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** Mirrors the engine's setElementHyperlink validation so the dialog refuses
 *  exactly what the command would reject. An empty string clears the link. */
export function validPptHyperlink(value: string): boolean {
  if (value === '') return true;
  if ([...value].length > 2048 || /\s/.test(value)) return false;
  return /^(https?:\/\/|mailto:)\S+$/i.test(value);
}

/** The 插入 > 链接 command: attach or clear an external hyperlink on the
 *  currently selected element. */
export function OfficePptLinkMenu({
  session,
  element,
  disabled,
  locked,
  inline
}: {
  session: OfficeSession;
  element?: OfficeElement | undefined;
  disabled?: boolean;
  locked?: boolean;
  inline?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const current = element?.hyperlink;
  const canEdit = Boolean(element) && !disabled && !locked;
  const start = () => {
    setUrl(current ?? '');
    setError('');
    setOpen(true);
  };
  const save = (remove = false) => {
    if (!element) return;
    const target = remove ? '' : url.trim();
    if (!validPptHyperlink(target)) {
      setError(interfaceCopy('请输入完整的 http://、https:// 或 mailto: 地址。'));
      return;
    }
    session.apply(`hyperlink:${element.elementId}:${target}`, [
      { type: 'setElementHyperlink', elementId: element.elementId, url: target }
    ]);
    setOpen(false);
  };
  return (
    <>
      <Button type="text" aria-label={interfaceCopy('链接')} disabled={!canEdit} onClick={start}>
        <Link size={inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('链接')}</span>
      </Button>
      {open && element ? (
        <Modal
          open
          title={current ? interfaceCopy('编辑链接') : interfaceCopy('插入链接')}
          overlaySize="compact"
          onCancel={() => setOpen(false)}
          onOk={() => save()}
          okText={interfaceCopy('应用')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ disabled: !canEdit }}
        >
          <div className="office-word-link-fields">
            <label>
              {interfaceCopy('链接地址')}
              <TextInput
                aria-label={interfaceCopy('链接地址')}
                placeholder="https://example.com"
                value={url}
                maxLength={2048}
                disabled={!canEdit}
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            {error ? (
              <StatusNotice as="p" tone="error" role="alert">
                {error}
              </StatusNotice>
            ) : null}
            {current ? (
              <div className="office-word-link-actions">
                <Button type="text" disabled={!canEdit} onClick={() => save(true)}>
                  {interfaceCopy('移除链接')}
                </Button>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
