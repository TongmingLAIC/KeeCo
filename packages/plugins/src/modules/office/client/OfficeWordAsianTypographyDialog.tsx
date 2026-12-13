import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Checkbox, Modal } from '@keeco/components/basic';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

type Format = NonNullable<DocxBlock['format']>;

/** Word 中文版式 → 选项: the line-breaking flags that are not already on the
 *  dialog's main grid. Each one maps straight onto a setParagraphStyle field. */
const TYPOGRAPHY_OPTIONS: ReadonlyArray<[keyof Format, string]> = [
  ['overflowPunct', '允许标点溢出边界'],
  ['topLinePunct', '允许行首标点悬挂'],
  ['adjustRightInd', '自动调整右缩进'],
  ['suppressAutoHyphens', '禁止自动断字'],
  ['suppressLineNumbers', '禁止行号'],
  ['mirrorIndents', '镜像缩进']
];

export function OfficeWordAsianTypographyDialog({
  session,
  blockId,
  format,
  locked = false,
  onClose
}: {
  session: OfficeSession;
  blockId: string;
  format: Format;
  locked?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [draft, setDraft] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(TYPOGRAPHY_OPTIONS.map(([key]) => [key, format[key] === true]))
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const apply = async () => {
    if (locked || saving) return;
    // Send only the flags that differ, so opening and confirming leaves the
    // paragraph's inherited settings alone.
    const change = Object.fromEntries(
      TYPOGRAPHY_OPTIONS.filter(([key]) => draft[key] !== (format[key] === true)).map(([key]) => [
        key,
        draft[key] === true
      ])
    );
    if (Object.keys(change).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setError('');
    const saved = await session.run('transact', {
      commands: [{ type: 'setParagraphStyle', blockId, ...change }]
    });
    setSaving(false);
    if (saved) onClose();
    else setError(interfaceCopy('设置未保存，请核对文档状态后重试。'));
  };
  return (
    <Modal
      open
      title={interfaceCopy('中文版式选项')}
      overlaySize="compact"
      onCancel={() => onClose()}
      onOk={() => void apply()}
      okText={interfaceCopy('确定')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      okButtonProps={{ disabled: locked }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-bookmark-fields">
        {TYPOGRAPHY_OPTIONS.map(([key, label]) => (
          <Checkbox
            key={key}
            checked={draft[key] === true}
            disabled={locked || saving}
            onChange={(event) => {
              const checked = event.target.checked;
              setDraft((previous) => ({ ...previous, [key]: checked }));
            }}
          >
            {interfaceCopy(label)}
          </Checkbox>
        ))}
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
      </div>
    </Modal>
  );
}
