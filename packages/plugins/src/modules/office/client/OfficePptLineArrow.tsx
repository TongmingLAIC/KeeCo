import { useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic';
import { ArrowLeftToLine, ArrowRightToLine } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Start/end triangular arrowhead toggles for a shape's outline. Both need a
 * visible line, so the control disables on a lineless shape. */
export function OfficePptLineArrow({
  start,
  end,
  disabled,
  onChange
}: {
  start?: boolean;
  end?: boolean;
  disabled: boolean;
  onChange: (patch: { lineStartArrow?: boolean; lineEndArrow?: boolean }) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const toggle = (
    label: string,
    Icon: typeof ArrowRightToLine,
    active: boolean,
    patch: { lineStartArrow?: boolean; lineEndArrow?: boolean }
  ) => (
    <Button
      type="text"
      aria-pressed={active}
      aria-label={interfaceCopy(label)}
      onClick={() => onChange(patch)}
    >
      <Icon size={15} aria-hidden />
      <span>{interfaceCopy(label)}</span>
    </Button>
  );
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
          aria-label={interfaceCopy('箭头')}
          aria-expanded={expanded}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <ArrowRightToLine size={15} aria-hidden />
          <span>{interfaceCopy('箭头')}</span>
        </Button>
      )}
    >
      <div className="office-ppt-settings-menu" role="group" aria-label={interfaceCopy('箭头选项')}>
        {toggle('起点箭头', ArrowLeftToLine, Boolean(start), { lineStartArrow: !start })}
        {toggle('终点箭头', ArrowRightToLine, Boolean(end), { lineEndArrow: !end })}
      </div>
    </OfficeToolbarPopover>
  );
}
