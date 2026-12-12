import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, Popover } from '@keeco/components/basic';
import { ArrowDownAZ, ChevronDown } from 'lucide-react';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

const OPTIONS: Array<{ value: 'horz' | 'vert' | 'vert270' | 'eaVert'; label: string }> = [
  { value: 'horz', label: '横排文字' },
  { value: 'vert', label: '竖排文字' },
  { value: 'vert270', label: '竖排文字（旋转 270°）' },
  { value: 'eaVert', label: '东亚竖排' }
];

/** The 文字方向 control: write a:bodyPr@vert on the selected shape's text body. */
export function OfficePptTextDirectionMenu({
  session,
  element,
  disabled,
  locked,
  compact
}: {
  session: OfficeSession;
  element?: OfficeElement | undefined;
  disabled?: boolean;
  locked?: boolean;
  compact?: boolean;
}) {
  useInterfaceLanguage();
  const canEdit = Boolean(element) && element?.kind === 'shape' && !disabled && !locked;
  const current = element?.textDirection ?? 'horz';
  const apply = (direction: 'horz' | 'vert' | 'vert270' | 'eaVert') => {
    if (!element) return;
    session.apply(`direction:${element.elementId}:${direction}`, [
      { type: 'setTextDirection', elementId: element.elementId, direction }
    ]);
  };
  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      content={
        <div
          className="office-ppt-settings-menu"
          role="group"
          aria-label={interfaceCopy('文字方向')}
        >
          {OPTIONS.map((option) => (
            <Button
              key={option.value}
              type="text"
              disabled={!canEdit}
              aria-pressed={current === option.value}
              onClick={() => apply(option.value)}
            >
              {interfaceCopy(option.label)}
            </Button>
          ))}
        </div>
      }
    >
      <Button type="text" aria-label={interfaceCopy('文字方向')} disabled={!canEdit}>
        <ArrowDownAZ size={compact ? 15 : 18} aria-hidden />
        <span>{interfaceCopy('文字方向')}</span>
        <ChevronDown size={10} aria-hidden />
      </Button>
    </Popover>
  );
}
