import { useEffect, useRef, useState } from 'react';
import { Button, Radio } from '@keeco/components/basic';
import { Frame } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Preset text-body inner margins in EMU (914400 = 1 inch). The value applies to
 * all four sides so the box padding stays uniform. */
const LEVELS: Array<[number, string]> = [
  [0, '无'],
  [45720, '窄'],
  [91440, '常规'],
  [182880, '宽']
];

/** Uniform text-body margin presets for a selected shape. */
export function OfficePptTextInsets({
  value,
  disabled,
  onChange
}: {
  value?: { left: number; right: number; top: number; bottom: number };
  disabled: boolean;
  onChange: (inset: number) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const current = value?.left ?? 91440;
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
          aria-label={interfaceCopy('文本边距')}
          aria-expanded={expanded}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <Frame size={15} aria-hidden />
          <span>{interfaceCopy('文本边距')}</span>
        </Button>
      )}
    >
      <Radio.Group
        className="office-ppt-text-insets"
        aria-label={interfaceCopy('文本边距选项')}
        value={String(current)}
        disabled={disabled}
        onChange={(event) => {
          onChange(Number(event.target.value));
          setOpen(false);
          trigger.current?.focus();
        }}
      >
        {LEVELS.map(([inset, label]) => (
          <Radio key={inset} value={String(inset)}>
            {interfaceCopy(label)}
          </Radio>
        ))}
      </Radio.Group>
    </OfficeToolbarPopover>
  );
}
