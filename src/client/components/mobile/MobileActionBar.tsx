import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMobileShellSlot } from './MobileShell';
import './MobileActionBar.css';

export type MobileActionBarProps = {
  /** The single primary action of the current level, rendered at the trailing edge. */
  primary: ReactNode;
  secondary?: ReactNode;
  /** Accessible name of the action group. */
  label?: string | undefined;
  className?: string | undefined;
};

/**
 * Inside the mobile shell the bar joins the shell's bottom area, which follows
 * the visual viewport. Elsewhere it sticks to the bottom of its scroll container.
 */
export function MobileActionBar({ primary, secondary, label, className }: MobileActionBarProps) {
  const slot = useMobileShellSlot('actionBar', true);
  if (slot === null) return null;
  const bar = (
    <div
      role="group"
      aria-label={label}
      className={['keeco-mobile-action-bar', className].filter(Boolean).join(' ')}
      data-placement={slot ? 'shell' : 'inline'}
    >
      {secondary && <div className="keeco-mobile-action-bar-secondary">{secondary}</div>}
      <div className="keeco-mobile-action-bar-primary">{primary}</div>
    </div>
  );
  return slot ? createPortal(bar, slot) : bar;
}
