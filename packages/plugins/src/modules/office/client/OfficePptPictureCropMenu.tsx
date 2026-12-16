import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal, StatusNotice } from '@keeco/components/basic';
import { Crop } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

type CropInsets = { left: number; top: number; right: number; bottom: number };
const ZERO: CropInsets = { left: 0, top: 0, right: 0, bottom: 0 };
const SIDES = ['left', 'top', 'right', 'bottom'] as const;

/** Mirrors the engine's setPictureCrop validation: each inset is a 0..99 percent
 *  trim, and each axis must leave at least one percent of the source visible. */
export function validPictureCrop(crop: CropInsets): boolean {
  return (
    SIDES.every((side) => Number.isFinite(crop[side]) && crop[side] >= 0 && crop[side] <= 99) &&
    crop.left + crop.right < 100 &&
    crop.top + crop.bottom < 100
  );
}

/** The 图片格式 > 裁剪 command: trim a picture's source to a sub-rectangle. */
export function OfficePptPictureCropMenu({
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
  const [crop, setCrop] = useState<CropInsets>(ZERO);
  const [error, setError] = useState('');
  const current = element?.crop;
  const canEdit = Boolean(element) && element?.kind === 'picture' && !disabled && !locked;
  const start = () => {
    setCrop(current ?? ZERO);
    setError('');
    setOpen(true);
  };
  const save = (next = crop) => {
    if (!element) return;
    if (!validPictureCrop(next)) {
      setError(interfaceCopy('每边裁剪需在 0–99% 之间，且每个方向至少保留 1% 图像。'));
      return;
    }
    session.apply(`crop:${element.elementId}:${SIDES.map((side) => next[side]).join(',')}`, [
      { type: 'setPictureCrop', elementId: element.elementId, crop: next }
    ]);
    setOpen(false);
  };
  const labels: Record<(typeof SIDES)[number], string> = {
    left: interfaceCopy('左'),
    top: interfaceCopy('上'),
    right: interfaceCopy('右'),
    bottom: interfaceCopy('下')
  };
  return (
    <>
      <Button type="text" aria-label={interfaceCopy('裁剪')} disabled={!canEdit} onClick={start}>
        <Crop size={inline ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('裁剪')}</span>
      </Button>
      {open && element ? (
        <Modal
          open
          title={interfaceCopy('裁剪图片')}
          overlaySize="compact"
          onCancel={() => setOpen(false)}
          onOk={() => save()}
          okText={interfaceCopy('应用')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ disabled: !canEdit }}
        >
          <div className="office-ppt-crop-fields">
            {SIDES.map((side) => (
              <label key={side} className="office-ppt-crop-field">
                <span>
                  {labels[side]}
                  {interfaceCopy(' %')}
                </span>
                <InputNumber
                  aria-label={interfaceCopy('{{v0}}边裁剪百分比', { v0: labels[side] })}
                  size="small"
                  min={0}
                  max={99}
                  step={1}
                  value={crop[side]}
                  disabled={!canEdit}
                  onChange={(next) =>
                    setCrop((prev) => ({ ...prev, [side]: typeof next === 'number' ? next : 0 }))
                  }
                />
              </label>
            ))}
            {error ? (
              <StatusNotice as="p" tone="error" className="office-ppt-crop-error" role="alert">
                {error}
              </StatusNotice>
            ) : null}
            <Button type="text" disabled={!canEdit} onClick={() => save(ZERO)}>
              {interfaceCopy('重置裁剪')}
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
