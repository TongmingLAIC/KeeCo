import { useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic';
import { Check, FlipHorizontal2, FlipVertical2, RotateCw, RotateCcw } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Rotation and mirror presets for the selected shape. Rotation is absolute
 * clockwise degrees; the flip toggles are independent of it. */
export function OfficePptRotateMenu({
  rotationDeg,
  flipH,
  flipV,
  disabled,
  onRotate,
  onFlip
}: {
  rotationDeg?: number;
  flipH?: boolean;
  flipV?: boolean;
  disabled: boolean;
  onRotate: (rotationDeg: number) => void;
  onFlip: (patch: { flipH?: boolean; flipV?: boolean }) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const current = Math.round(rotationDeg ?? 0);
  const rotate = (label: string, value: number, Icon: typeof RotateCw) => (
    <Button
      type="text"
      aria-pressed={current === value}
      aria-label={interfaceCopy(label)}
      onClick={() => onRotate(value)}
    >
      <Icon size={15} aria-hidden />
      <span>{interfaceCopy(label)}</span>
      {current === value ? <Check size={14} aria-hidden /> : null}
    </Button>
  );
  const flip = (label: string, Icon: typeof FlipHorizontal2, active: boolean, patch: object) => (
    <Button
      type="text"
      aria-pressed={active}
      aria-label={interfaceCopy(label)}
      onClick={() => onFlip(patch)}
    >
      <Icon size={15} aria-hidden />
      <span>{interfaceCopy(label)}</span>
      {active ? <Check size={14} aria-hidden /> : null}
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
          aria-label={interfaceCopy('旋转')}
          aria-expanded={expanded}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <RotateCw size={15} aria-hidden />
          <span>{interfaceCopy('旋转')}</span>
        </Button>
      )}
    >
      <div
        className="office-ppt-settings-menu"
        role="group"
        aria-label={interfaceCopy('旋转与翻转')}
      >
        {rotate('不旋转', 0, RotateCcw)}
        {rotate('顺时针 90°', 90, RotateCw)}
        {rotate('旋转 180°', 180, RotateCw)}
        {rotate('顺时针 270°', 270, RotateCw)}
        {flip('水平翻转', FlipHorizontal2, Boolean(flipH), { flipH: !flipH })}
        {flip('垂直翻转', FlipVertical2, Boolean(flipV), { flipV: !flipV })}
      </div>
    </OfficeToolbarPopover>
  );
}
