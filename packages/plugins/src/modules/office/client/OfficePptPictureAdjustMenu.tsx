import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, InputNumber, Modal, StatusNotice } from '@keeco/components/basic';
import { SunMedium } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

type Adjustment = { brightness: number; contrast: number };
const NEUTRAL: Adjustment = { brightness: 0, contrast: 0 };

/** Mirrors the engine's setPictureLum validation: each offset is a -100..100
 *  percent; 0/0 clears the adjustment. */
export function validPictureLum(adjust: Adjustment): boolean {
  return (
    Number.isFinite(adjust.brightness) &&
    Number.isFinite(adjust.contrast) &&
    adjust.brightness >= -100 &&
    adjust.brightness <= 100 &&
    adjust.contrast >= -100 &&
    adjust.contrast <= 100
  );
}

/** The 绘图 > 图片校正 command: adjust a picture's brightness and contrast. */
export function OfficePptPictureAdjustMenu({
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
  const [adjust, setAdjust] = useState<Adjustment>(NEUTRAL);
  const [error, setError] = useState('');
  const current = element?.lum;
  const canEdit = Boolean(element) && element?.kind === 'picture' && !disabled && !locked;
  const start = () => {
    setAdjust(current ?? NEUTRAL);
    setError('');
    setOpen(true);
  };
  const save = () => {
    if (!element) return;
    if (!validPictureLum(adjust)) {
      setError(interfaceCopy('亮度与对比度需在 -100% 到 100% 之间。'));
      return;
    }
    session.apply(`lum:${element.elementId}:${adjust.brightness},${adjust.contrast}`, [
      { type: 'setPictureLum', elementId: element.elementId, ...adjust }
    ]);
    setOpen(false);
  };
  return (
    <>
      <Button
        type="text"
        htmlType="button"
        aria-label={interfaceCopy('图片校正')}
        title={
          canEdit ? interfaceCopy('图片校正 · 调整亮度与对比度') : interfaceCopy('请先选中图片')
        }
        disabled={!canEdit}
        onMouseDown={(event) => event.preventDefault()}
        onClick={start}
      >
        <SunMedium size={15} aria-hidden />
        <span>{interfaceCopy('图片校正')}</span>
      </Button>
      {open && element ? (
        <Modal
          open
          title={interfaceCopy('图片校正')}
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
            aria-label={interfaceCopy('图片校正')}
          >
            <label className="office-ppt-picture-adjust-field">
              <span>{interfaceCopy('亮度 %')}</span>
              <InputNumber
                aria-label={interfaceCopy('亮度百分比')}
                size="small"
                min={-100}
                max={100}
                step={5}
                value={adjust.brightness}
                disabled={!canEdit}
                onChange={(value) =>
                  setAdjust((prev) => ({
                    ...prev,
                    brightness: typeof value === 'number' ? value : 0
                  }))
                }
              />
            </label>
            <label className="office-ppt-picture-adjust-field">
              <span>{interfaceCopy('对比度 %')}</span>
              <InputNumber
                aria-label={interfaceCopy('对比度百分比')}
                size="small"
                min={-100}
                max={100}
                step={5}
                value={adjust.contrast}
                disabled={!canEdit}
                onChange={(value) =>
                  setAdjust((prev) => ({
                    ...prev,
                    contrast: typeof value === 'number' ? value : 0
                  }))
                }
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
                setAdjust(NEUTRAL);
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
