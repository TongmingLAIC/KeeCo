import { forwardRef, type HTMLAttributes } from 'react';
import './SplitHandle.css';

export interface SplitHandleProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'className' | 'style' | 'role' | 'tabIndex' | 'aria-orientation'
> {
  edge?: 'left' | 'right';
  active?: boolean;
  hideWhenCompact?: boolean;
  /** Separator axis; the shared handle defaults to a vertical divider. */
  orientation?: 'horizontal' | 'vertical';
  /** Extra class merged after the shared handle classes. */
  className?: string;
}

export const SplitHandle = forwardRef<HTMLDivElement, SplitHandleProps>(function SplitHandle(
  { edge = 'left', active, hideWhenCompact = true, orientation = 'vertical', className, ...props },
  ref
) {
  return (
    <div
      {...props}
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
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
