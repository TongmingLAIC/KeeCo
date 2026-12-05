import { useEffect, useRef, useState } from 'react';
import { Button, Radio } from '@keeco/components/basic';
import { Blend } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Preset solid-fill transparency levels in percent; the menu only writes an
 * explicit fill, so an unfilled or gradient shape stays unaffected. */
const LEVELS = [0, 25, 50, 75] as const;

/** Solid fill transparency picker for a selected shape. Values are the
 * transparency percent the kernel stores (0 opaque, 100 clear). */
export function OfficePptFillTransparency({
  value,
  disabled,
  onChange
}: {
  value?: number;
  disabled: boolean;
  onChange: (transparency: number) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const current = value ?? 0;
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
          data-control="shape-fill-transparency"
          aria-label={interfaceCopy('填充透明度')}
          aria-expanded={expanded}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <Blend size={15} aria-hidden />
          <span>{interfaceCopy('填充透明度')}</span>
          {current > 0 ? (
            <span className="office-ppt-fill-transparency-current">{current}%</span>
          ) : null}
        </Button>
      )}
    >
      <Radio.Group
        className="office-ppt-fill-transparency"
        aria-label={interfaceCopy('填充透明度选项')}
        value={String(current)}
        disabled={disabled}
        onChange={(event) => {
          onChange(Number(event.target.value));
          setOpen(false);
          trigger.current?.focus();
        }}
      >
        {LEVELS.map((level) => (
          <Radio key={level} value={String(level)}>
            {level === 0
              ? interfaceCopy('不透明')
              : interfaceCopy('{{v0}}%', { v0: String(level) })}
          </Radio>
        ))}
      </Radio.Group>
    </OfficeToolbarPopover>
  );
}
