import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { PanelBottom } from 'lucide-react';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** The 插入 > 页脚 command: set or clear the current slide's footer text. The
 *  engine writes a bottom-centred type="ftr" text box; an empty value removes it. */
export function OfficePptFooterMenu({
  session,
  slide,
  disabled,
  locked,
  compact,
  inline
}: {
  session: OfficeSession;
  slide?: OfficeSlide | undefined;
  disabled?: boolean;
  locked?: boolean;
  compact?: boolean;
  inline?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const current = slide?.footer;
  const canEdit = Boolean(slide) && !disabled && !locked;
  const start = () => {
    setText(current ?? '');
    setOpen(true);
  };
  const save = (remove = false) => {
    if (!slide) return;
    const value = remove ? '' : text.trim();
    session.apply(`footer:${slide.slideId}:${value}`, [
      { type: 'setSlideFooter', slideId: slide.slideId, text: value }
    ]);
    setOpen(false);
  };
  return (
    <>
      <Button type="text" aria-label={interfaceCopy('页脚')} disabled={!canEdit} onClick={start}>
        <PanelBottom size={compact || inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('页脚')}</span>
      </Button>
      {open && slide ? (
        <Modal
          open
          title={current ? interfaceCopy('编辑页脚') : interfaceCopy('插入页脚')}
          overlaySize="compact"
          onCancel={() => setOpen(false)}
          onOk={() => save()}
          okText={interfaceCopy('应用')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ disabled: !canEdit }}
        >
          <div className="office-word-link-fields">
            <label>
              {interfaceCopy('页脚文字')}
              <TextInput
                aria-label={interfaceCopy('页脚文字')}
                placeholder={interfaceCopy('例如：机密 · 2026')}
                value={text}
                maxLength={1024}
                disabled={!canEdit}
                onChange={(event) => setText(event.target.value)}
              />
            </label>
            {current ? (
              <div className="office-word-link-actions">
                <Button type="text" disabled={!canEdit} onClick={() => save(true)}>
                  {interfaceCopy('移除页脚')}
                </Button>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
