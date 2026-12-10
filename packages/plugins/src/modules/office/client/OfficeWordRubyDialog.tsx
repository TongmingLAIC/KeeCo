import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { OfficeCommand } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { wordDraftBlock, wordStructuralDraft } from './officeWordEditing';
import type { WordTextRange } from './OfficeWordText';
import './OfficeWordRubyDialog.css';

export interface WordRubySelection extends WordTextRange {
  blockId: string;
  paragraphText: string;
  /** True when the range already carries a guide; only removal is offered. */
  existing?: boolean;
  text: string;
}

/** Apply a phonetic guide (pinyin) over a text range, or remove the guide that
 *  covers it. The chosen range must sit inside one text run. */
export function OfficeWordRubyDialog({
  session,
  selection,
  onClose
}: {
  session: OfficeSession;
  selection: WordRubySelection;
  onClose: (range?: WordTextRange) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [pinyin, setPinyin] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const locked = Boolean(
    saving || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const save = async (remove = false) => {
    if (locked) return;
    const rubyText = pinyin.trim();
    if (!remove && !rubyText) {
      setError('请输入拼音。');
      return;
    }
    const draft = wordStructuralDraft(
      session.document?.result?.inspect?.blocks ?? [],
      session.staged
    );
    const baseline = draft.blocks.find((block) => block.blockId === selection.blockId);
    if (
      !baseline ||
      baseline.truncated ||
      wordDraftBlock(baseline, draft.staged).text !== selection.paragraphText
    ) {
      setError('这段文字已发生变化，请关闭窗口并重新选择。');
      return;
    }
    const commands: OfficeCommand[] = [
      {
        type: 'setRuby',
        blockId: selection.blockId,
        start: selection.start,
        count: selection.count,
        expectedText: selection.text,
        rubyText: remove ? null : rubyText
      }
    ];
    setSaving(true);
    setError('');
    const success = await session.run('transact', { commands });
    setSaving(false);
    if (success) onClose({ start: selection.start, count: selection.count });
    else setError('拼音未保存，请检查文档状态后重试。');
  };
  return (
    <Modal
      open
      title={interfaceCopy('拼音指南')}
      overlaySize="compact"
      afterOpenChange={(open) => {
        if (open) input.current?.focus();
      }}
      onCancel={() => onClose()}
      onOk={() => void save()}
      okText={interfaceCopy('应用')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      okButtonProps={{ disabled: locked || Boolean(selection.existing) || !pinyin.trim() }}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      <div className="office-word-ruby-fields">
        <p className="office-word-ruby-base">{selection.text}</p>
        <label>
          {interfaceCopy('拼音')}
          <TextInput
            ref={input}
            aria-label={interfaceCopy('拼音')}
            placeholder={interfaceCopy('例如：wén zì')}
            value={pinyin}
            maxLength={256}
            disabled={locked || selection.existing}
            onChange={(event) => setPinyin(event.target.value)}
          />
        </label>
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
        <div className="office-word-ruby-actions">
          <Button type="text" disabled={locked} onClick={() => void save(true)}>
            {interfaceCopy('移除拼音')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
