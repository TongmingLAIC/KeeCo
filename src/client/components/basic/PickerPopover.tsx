import { Popover, type PopoverProps } from 'antd';
import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { Button } from './Controls';
import './PickerPopover.css';

export const PickerTrigger = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  Omit<ComponentPropsWithoutRef<typeof Button>, 'type' | 'aria-haspopup'> & {
    emphasis?: 'heading' | 'label' | 'default' | 'pill' | 'row' | 'identity';
  }
>(function PickerTrigger({ emphasis = 'default', className, ...props }, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      type="text"
      aria-haspopup="dialog"
      className={['keeco-picker-trigger', className].filter(Boolean).join(' ')}
      data-emphasis={emphasis}
    />
  );
});

/** Compact searchable menus share their surface and responsive capacity. */
export function PickerPopover({
  overlaySize = 'compact',
  ...props
}: Omit<PopoverProps, 'styles' | 'classNames' | 'overlayStyle' | 'overlayInnerStyle'> & {
  overlaySize?: 'compact' | 'standard' | 'wide';
}) {
  return (
    <Popover
      {...props}
      arrow={false}
      align={{
        ...props.align,
        overflow: { adjustX: true, adjustY: true, shiftX: true, ...props.align?.overflow }
      }}
      classNames={{
        root: 'keeco-picker-popover-root',
        container: `keeco-picker-popover keeco-picker-popover-${overlaySize}`
      }}
    />
  );
}

export function PickerPopoverDialog({
  onDismiss,
  ...props
}: Omit<ComponentPropsWithoutRef<'div'>, 'role' | 'onKeyDown'> & { onDismiss: () => void }) {
  return (
    <div
      {...props}
      role="dialog"
      aria-modal="false"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }
      }}
    />
  );
}
