import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal, Select } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { OfficeSession } from './useOfficeSession';

/** Common caption labels; the engine numbers them per label independently. */
export const WORD_CAPTION_LABELS = ['图', '表', '公式'] as const;
export const WORD_CAPTION_TEXT_MAX = 1024;
/** Sentinel choice that clears the label so the free-text field takes over. */
const CUSTOM_CAPTION_LABEL = '__custom';

export function OfficeWordCaptionDialog({
  session,
  afterBlockId,
  locked,
  onClose
}: {
  session: OfficeSession;
  /** Caption is inserted right after this paragraph; omit to append to the body. */
  afterBlockId?: string;
  locked: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [label, setLabel] = useState<string>(WORD_CAPTION_LABELS[0]);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const trimmed = text.trim();
  const trimmedLabel = label.trim();
  const save = async () => {
    if (locked || saving) return;
    if (!trimmedLabel) {
      setError(interfaceCopy('请输入题注标签，例如 图 或 表。'));
      return;
    }
    setSaving(true);
    setError('');
    const success = await session.run('transact', {
      commands: [
        {
          type: 'insertCaption',
          ...(afterBlockId ? { afterBlockId } : {}),
          label: trimmedLabel,
          text: trimmed
        }
      ]
    });
    setSaving(false);
    if (success) onClose();
    else setError(interfaceCopy('题注未插入，请检查文档状态后重试。'));
  };
  return (
    <Modal
      open
      title={interfaceCopy('插入题注')}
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
          {interfaceCopy('标签')}
          <Select
            aria-label={interfaceCopy('题注标签')}
            value={
              WORD_CAPTION_LABELS.includes(label as (typeof WORD_CAPTION_LABELS)[number])
                ? label
                : CUSTOM_CAPTION_LABEL
            }
            disabled={locked || saving}
            options={[
              ...WORD_CAPTION_LABELS.map((value) => ({ value, label: value })),
              { value: CUSTOM_CAPTION_LABEL, label: interfaceCopy('自定义…') }
            ]}
            onChange={(value: string) => {
              setLabel(value === CUSTOM_CAPTION_LABEL ? '' : value);
              setError('');
            }}
          />
        </label>
        {!WORD_CAPTION_LABELS.includes(label as (typeof WORD_CAPTION_LABELS)[number]) ? (
          <label>
            {interfaceCopy('自定义标签')}
            <TextInput
              aria-label={interfaceCopy('自定义标签')}
              placeholder={interfaceCopy('例如 示例')}
              value={label}
              maxLength={32}
              disabled={locked || saving}
              onChange={(event) => {
                setLabel(event.target.value);
                setError('');
              }}
            />
          </label>
        ) : null}
        <label>
          {interfaceCopy('题注文字')}
          <TextInput
            ref={input}
            aria-label={interfaceCopy('题注文字')}
            placeholder={interfaceCopy('例如 系统架构示意')}
            value={text}
            maxLength={WORD_CAPTION_TEXT_MAX}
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
          {interfaceCopy('题注将以「{{v0}} 编号 文字」的形式作为独立一段插入到所选段落之后。', {
            v0: trimmedLabel || interfaceCopy('标签')
          })}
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
