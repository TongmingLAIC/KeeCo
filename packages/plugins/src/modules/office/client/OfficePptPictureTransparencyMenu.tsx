import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal, StatusNotice } from '@keeco/components/basic';
import { Droplet } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** Mirrors the engine's setPictureTransparency validation: a 0..100 percent,
 *  where 0 is opaque and 100 fully transparent. */
export function validPictureTransparency(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

/** The 绘图 > 图片透明度 command: fade a picture through a:blip/a:alphaModFix. */
export function OfficePptPictureTransparencyMenu({
  session,
  element,
  disabled,
  locked
}: {
  session: OfficeSession;
  element?: OfficeElement | undefined;
  disabled?: boolean;
  locked?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(0);
  const [error, setError] = useState('');
  const current = element?.transparency ?? 0;
  const canEdit = Boolean(element) && element?.kind === 'picture' && !disabled && !locked;
  const start = () => {
    setValue(current);
    setError('');
    setOpen(true);
  };
  const save = () => {
    if (!element) return;
    if (!validPictureTransparency(value)) {
      setError(interfaceCopy('透明度需在 0% 到 100% 之间。'));
      return;
    }
    session.apply(`alpha:${element.elementId}:${value}`, [
      { type: 'setPictureTransparency', elementId: element.elementId, transparency: value }
    ]);
    setOpen(false);
  };
  return (
    <>
      <Button
        type="text"
        htmlType="button"
        aria-label={interfaceCopy('图片透明度')}
        title={canEdit ? interfaceCopy('图片透明度 · 淡化图片') : interfaceCopy('请先选中图片')}
        disabled={!canEdit}
        onMouseDown={(event) => event.preventDefault()}
        onClick={start}
      >
        <Droplet size={15} aria-hidden />
        <span>{interfaceCopy('图片透明度')}</span>
      </Button>
      {open && element ? (
        <Modal
          open
          title={interfaceCopy('图片透明度')}
          overlaySize="compact"
          onCancel={() => setOpen(false)}
          onOk={save}
          okText={interfaceCopy('应用')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ disabled: !canEdit }}
        >
          <div
            className="office-ppt-picture-adjust"
            role="group"
            aria-label={interfaceCopy('图片透明度')}
          >
            <label className="office-ppt-picture-adjust-field">
              <span>{interfaceCopy('透明度 %')}</span>
              <InputNumber
                aria-label={interfaceCopy('透明度百分比')}
                size="small"
                min={0}
                max={100}
                step={5}
                value={value}
                disabled={!canEdit}
                onChange={(next) => setValue(typeof next === 'number' ? next : 0)}
              />
            </label>
            {error ? (
              <StatusNotice
                as="p"
                tone="error"
                className="office-ppt-picture-adjust-error"
                role="alert"
              >
                {error}
              </StatusNotice>
            ) : null}
            <Button
              type="text"
              disabled={!canEdit}
              onClick={() => {
                setValue(0);
                setError('');
              }}
            >
              {interfaceCopy('重置')}
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
