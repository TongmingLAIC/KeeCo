import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button } from '@keeco/components/basic';
import { CircleSlash } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** The 绘图 > 图片灰度 toggle: convert a picture to grayscale or back. */
export function OfficePptPictureGrayscaleMenu({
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
  const canEdit = Boolean(element) && element?.kind === 'picture' && !disabled && !locked;
  const active = element?.grayscale === true;
  return (
    <Button
      type="text"
      htmlType="button"
      aria-label={interfaceCopy('图片灰度')}
      aria-pressed={active}
      title={
        canEdit ? interfaceCopy('图片灰度 · 转为灰度或恢复彩色') : interfaceCopy('请先选中图片')
      }
      disabled={!canEdit}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (!element) return;
        session.apply(`gray:${element.elementId}:${!active}`, [
          { type: 'setPictureGrayscale', elementId: element.elementId, grayscale: !active }
        ]);
      }}
    >
      <CircleSlash size={15} aria-hidden />
      <span>{interfaceCopy('图片灰度')}</span>
    </Button>
  );
}
