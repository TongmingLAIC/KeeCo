import { forwardRef, type HTMLAttributes } from 'react';
import './SplitHandle.css';

export interface SplitHandleProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'style' | 'role' | 'tabIndex'
> {
  edge?: 'left' | 'right';
  active?: boolean;
  hideWhenCompact?: boolean;
}

export const SplitHandle = forwardRef<HTMLDivElement, SplitHandleProps>(function SplitHandle(
  { edge = 'left', active, hideWhenCompact = true, className, ...props },
  ref
) {
  return (
    <div
      {...props}
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      data-edge={edge}
      className={[
        'keeco-split-handle',
        active && 'keeco-split-handle-active',
        hideWhenCompact && 'keeco-split-handle-responsive',
        className
      ]
        .filter(Boolean)
        .join(' ')}
    />
  );
});
