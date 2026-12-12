import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal } from '@keeco/components/basic';
import { Columns2 } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** The 分栏 command: flow a shape's text into 1–16 equal columns. */
export function OfficePptTextColumnsMenu({
  session,
  element,
  disabled,
  locked,
  compact,
  inline
}: {
  session: OfficeSession;
  element?: OfficeElement | undefined;
  disabled?: boolean;
  locked?: boolean;
  compact?: boolean;
  inline?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(1);
  const canEdit = Boolean(element) && element?.kind === 'shape' && !disabled && !locked;
  const current = element?.textColumns ?? 1;
  const start = () => {
    setCount(current);
    setOpen(true);
  };
  const save = () => {
    if (!element) return;
    const value = Math.max(1, Math.min(16, Math.round(count)));
    session.apply(`columns:${element.elementId}:${value}`, [
      { type: 'setTextColumns', elementId: element.elementId, count: value }
    ]);
    setOpen(false);
  };
  return (
    <>
      <Button type="text" aria-label={interfaceCopy('分栏')} disabled={!canEdit} onClick={start}>
        <Columns2 size={compact || inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('分栏')}</span>
      </Button>
      {open && element ? (
        <Modal
          open
          title={interfaceCopy('分栏')}
          overlaySize="compact"
          onCancel={() => setOpen(false)}
          onOk={save}
          okText={interfaceCopy('应用')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ disabled: !canEdit }}
        >
          <label className="office-ppt-columns-field">
            <span>{interfaceCopy('列数')}</span>
            <InputNumber
              aria-label={interfaceCopy('文本列数')}
              size="small"
              min={1}
              max={16}
              step={1}
              value={count}
              disabled={!canEdit}
              onChange={(next) => setCount(typeof next === 'number' ? next : 1)}
            />
          </label>
        </Modal>
      ) : null}
    </>
  );
}
