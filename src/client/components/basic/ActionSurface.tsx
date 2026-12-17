import { forwardRef, type HTMLAttributes, type KeyboardEvent, type SVGAttributes } from 'react';
import './ActionSurface.css';

function activateFromKey(event: KeyboardEvent, activate: () => void) {
  if (event.defaultPrevented || event.target !== event.currentTarget) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    activate();
  }
}

type SvgActionGroupProps = Omit<SVGAttributes<SVGGElement>, 'onClick' | 'role' | 'tabIndex'> & {
  'aria-label': string;
  onActivate: () => void;
};

export const SvgActionGroup = forwardRef<SVGGElement, SvgActionGroupProps>(function SvgActionGroup(
  { onActivate, onKeyDown, className, ...props },
  ref
) {
  return (
    <g
      {...props}
      ref={ref}
      role="button"
      tabIndex={0}
      className={['keeco-svg-action', className].filter(Boolean).join(' ')}
      onClick={onActivate}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        activateFromKey(event, onActivate);
      }}
    />
  );
});

export interface ActionSurfaceProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onClick'> {
  selected?: boolean;
  onActivate: () => void;
}

/** A content-rich action with keyboard parity, without nesting buttons inside buttons. */
export const ActionSurface = forwardRef<HTMLDivElement, ActionSurfaceProps>(function ActionSurface(
  { selected, onActivate, onKeyDown, className, ...props },
  ref
) {
  return (
    <div
      {...props}
      ref={ref}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      className={['keeco-action-surface', className].filter(Boolean).join(' ')}
      onClick={onActivate}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        activateFromKey(event, onActivate);
      }}
    />
  );
});
