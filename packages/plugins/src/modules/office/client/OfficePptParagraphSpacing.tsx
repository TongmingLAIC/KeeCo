import { useEffect, useRef, useState } from 'react';
import { Button, Radio } from '@keeco/components/basic';
import { MoveVertical } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Preset paragraph before/after spacing in points; 0 removes the spacing. */
const LEVELS = [0, 6, 12, 18] as const;

/** Paragraph spacing (段前/段后) picker. Both sides share one preset so the gap
 * above and below stays balanced. */
export function OfficePptParagraphSpacing({
  value,
  mixed,
  disabled,
  onChange
}: {
  /** Paragraph before/after spacing in points; 0 is no spacing. */
  value: number;
  mixed: boolean;
  disabled: boolean;
  onChange: (spacingPt: number) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const current = mixed
    ? interfaceCopy('混合格式')
    : `${Math.round(value * 100) / 100} ${interfaceCopy('磅')}`;
  return (
    <OfficeToolbarPopover
      placement="bottomLeft"
      open={open && !disabled}
      onOpenChange={(next) => setOpen(!disabled && next)}
      trigger={(expanded) => (
        <Button
          ref={trigger}
          type="text"
          htmlType="button"
          data-control="paragraph-spacing"
          aria-label={interfaceCopy('段前段后间距')}
          aria-expanded={expanded}
          title={interfaceCopy('当前段前段后：{{value}}', { value: current })}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <MoveVertical size={14} />
        </Button>
      )}
    >
      <div
        className="office-ppt-paragraph-spacing"
        ref={(node) => {
          if (open && node)
            (
              node.querySelector<HTMLInputElement>('input:checked') ??
              node.querySelector<HTMLInputElement>('input')
            )?.focus();
        }}
      >
        <span className="office-ppt-paragraph-spacing-current">
          {interfaceCopy('当前段前段后：{{value}}', { value: current })}
        </span>
        <Radio.Group
          className="office-ppt-paragraph-spacing-options"
          aria-label={interfaceCopy('段前段后间距选项')}
          value={mixed ? undefined : value}
          disabled={disabled}
          onChange={(event) => {
            onChange(Number(event.target.value));
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          {LEVELS.map((level) => (
            <Radio key={level} value={level}>
              {level === 0
                ? interfaceCopy('无段前段后')
                : interfaceCopy('{{v0}} 磅', { v0: String(level) })}
            </Radio>
          ))}
        </Radio.Group>
      </div>
    </OfficeToolbarPopover>
  );
}
