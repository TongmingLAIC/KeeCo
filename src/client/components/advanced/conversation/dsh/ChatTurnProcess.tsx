/** Source port of DSH TurnProcessNodeView. The host supplies persisted turn
 * settlement and elapsed time; successful turns alone can fold their process. */
import type { ReactNode } from 'react';
import { DisclosureChevron } from './process-icons';
import css from './ChatTurnProcess.module.css';
export function ChatTurnProcess({
  turnKey,
  icon,
  label,
  open,
  foldable,
  onToggle
}: {
  turnKey: string;
  icon?: ReactNode;
  label: string;
  open: boolean;
  foldable: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`sess-dsh ${css.root}`}
      data-turn-process={turnKey}
      data-open={open || undefined}
      disabled={!foldable}
      aria-expanded={foldable ? open : undefined}
      onClick={(event) => {
        event.currentTarget.focus();
        onToggle();
      }}
    >
      {icon}
      <span className={css.label}>{label}</span>
      {foldable && <DisclosureChevron expanded={open} className={css.chevron} />}
    </button>
  );
}
