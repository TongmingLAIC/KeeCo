import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button } from '@keeco/components/basic';
import { Hash } from 'lucide-react';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** The 插入 > 幻灯片编号 command: show or hide the current slide's own page
 *  number. The engine writes a bottom-right type="sldNum" text box holding a
 *  slide-number field, so the value follows the slide's position. */
export function OfficePptSlideNumberMenu({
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
  const on = Boolean(slide?.slideNumber);
  const canEdit = Boolean(slide) && !disabled && !locked;
  const toggle = () => {
    if (!slide || !canEdit) return;
    const show = !on;
    session.apply(`slide-number:${slide.slideId}:${show}`, [
      { type: 'setSlideNumber', slideId: slide.slideId, show }
    ]);
  };
  return (
    <Button
      type="text"
      aria-label={interfaceCopy('幻灯片编号')}
      aria-pressed={on}
      title={on ? interfaceCopy('隐藏本页编号') : interfaceCopy('显示本页编号')}
      disabled={!canEdit}
      onClick={toggle}
    >
      <Hash size={compact || inline ? 15 : 18} aria-hidden />
      <span>{interfaceCopy('幻灯片编号')}</span>
    </Button>
  );
}
