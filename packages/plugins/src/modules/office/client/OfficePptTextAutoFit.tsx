import { useEffect, useRef, useState } from 'react';
import { Button, Radio } from '@keeco/components/basic';
import { ScanText } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

type AutoFit = 'none' | 'shrinkText' | 'resizeShape';

/** How a shape's text body fits its frame, shared by the paragraph menu and the
 * compact toolbar. Absent value means the shape sets no fit node. */
export function OfficePptTextAutoFit({
  value,
  disabled,
  onChange
}: {
  value?: AutoFit;
  disabled: boolean;
  onChange: (value: AutoFit) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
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
          data-control="paragraph-auto-fit"
          aria-label={interfaceCopy('自动调整')}
          aria-expanded={expanded}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
        >
          <ScanText size={14} />
        </Button>
      )}
    >
      <Radio.Group
        className="office-ppt-auto-fit"
        aria-label={interfaceCopy('自动调整选项')}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.value as AutoFit);
          setOpen(false);
          trigger.current?.focus();
        }}
      >
        <Radio value="none">{interfaceCopy('不自动调整')}</Radio>
        <Radio value="shrinkText">{interfaceCopy('溢出时缩小文字')}</Radio>
        <Radio value="resizeShape">{interfaceCopy('调整形状以适应文字')}</Radio>
      </Radio.Group>
    </OfficeToolbarPopover>
  );
}
