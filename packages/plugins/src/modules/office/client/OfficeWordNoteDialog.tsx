import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { OfficeSession } from './useOfficeSession';

/** The note body is stored verbatim, so it shares the 1024-character command cap. */
export const WORD_NOTE_MAX = 1024;

export function OfficeWordNoteDialog({
  session,
  kind,
  blockId,
  at,
  locked,
  onClose
}: {
  session: OfficeSession;
  kind: 'footnote' | 'endnote';
  blockId: string;
  /** Scalar offset in the paragraph where the reference is inserted; end when omitted. */
  at?: number;
  locked: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const trimmed = text.trim();
  const label = kind === 'footnote' ? interfaceCopy('插入脚注') : interfaceCopy('插入尾注');
  const save = async () => {
    if (locked || saving) return;
    if (!trimmed) {
      setError(
        interfaceCopy('请输入{{v0}}内容。', {
          v0: kind === 'footnote' ? interfaceCopy('脚注') : interfaceCopy('尾注')
        })
      );
      return;
    }
    setSaving(true);
    setError('');
    const success = await session.run('transact', {
      commands: [
        {
          type: kind === 'footnote' ? 'insertFootnote' : 'insertEndnote',
          blockId,
          text: trimmed,
          ...(at === undefined ? {} : { at })
        }
      ] as never
    });
    setSaving(false);
    if (success) onClose();
    else setError(interfaceCopy('{{v0}}未写入，请检查文档状态后重试。', { v0: label }));
  };
  return (
    <Modal
      open
      title={label}
      overlaySize="compact"
      afterOpenChange={(open) => {
        if (open) input.current?.focus();
      }}
      onCancel={() => onClose()}
      onOk={() => void save()}
      okText={interfaceCopy('插入')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      okButtonProps={{ disabled: locked }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-bookmark-fields">
        <label>
          {interfaceCopy('注释内容')}
          <TextInput
            ref={input}
            aria-label={interfaceCopy('注释内容')}
            placeholder={interfaceCopy('例如 见附录')}
            value={text}
            maxLength={WORD_NOTE_MAX}
            disabled={locked || saving}
            onChange={(event) => {
              setText(event.target.value);
              setError('');
            }}
            onPressEnter={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              void save();
            }}
          />
        </label>
        <p className="sess-muted">
          {kind === 'footnote'
            ? interfaceCopy('脚注会在当前段落插入编号，并在本页底部显示注释文字。')
            : interfaceCopy('尾注会在当前段落插入编号，并在文档末尾显示注释文字。')}
        </p>
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
        <div className="office-word-bookmark-actions">
          <Button type="text" disabled={locked || saving} onClick={() => onClose()}>
            {interfaceCopy('取消')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
