import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import nextIcon from '../../shared/assets/mobile/chevronRight.svg';
import { Check, type LucideIcon } from 'lucide-react';
import type { Ref } from 'react';
import './MobileComposerMenu.css';

export interface MobileComposerMenuAction {
  id: string;
  label: string;
  icon: LucideIcon;
  artwork?: SpectrumIconName;
  source?: boolean;
  disabled?: boolean;
  reason?: string;
  selected?: boolean;
  onSelect(): void;
}

export function MobileComposerMenu({
  actions,
  panelRef
}: {
  actions: MobileComposerMenuAction[];
  panelRef?: Ref<HTMLDivElement>;
}) {
  function option({
    id,
    label,
    icon: Icon,
    artwork,
    source,
    disabled,
    reason,
    selected,
    onSelect
  }: MobileComposerMenuAction) {
    return (
      <button
        key={id}
        type="button"
        role="option"
        aria-selected={Boolean(selected)}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className="keeco-composer-add-icon">
          {panelRef && artwork ? (
            <SpectrumIcon name={artwork} size={source ? 31.308 : 27.077} fitArtwork />
          ) : (
            <Icon aria-hidden />
          )}
        </span>
        <span className="keeco-composer-add-label">
          <span>{label}</span>
          {reason ? <small>{reason}</small> : null}
        </span>
        {selected ? (
          <Check className="keeco-composer-add-check" aria-hidden />
        ) : panelRef && !source ? (
          <img src={nextIcon} width="16" height="16" alt="" />
        ) : null}
      </button>
    );
  }
  if (!panelRef) return <div className="keeco-composer-add-actions">{actions.map(option)}</div>;
  const sources = actions.filter((action) => action.source);
  const modes = actions.filter((action) => !action.source);
  return (
    <div
      className="keeco-composer-add-panel"
      ref={panelRef}
      tabIndex={-1}
      role="listbox"
      aria-label={interfaceCopy('添加内容')}
      onKeyDown={(event) => {
        const direction = ['ArrowRight', 'ArrowDown'].includes(event.key)
          ? 1
          : ['ArrowLeft', 'ArrowUp'].includes(event.key)
            ? -1
            : 0;
        if (!direction && !['Home', 'End'].includes(event.key)) return;
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')
        ];
        if (!controls.length) return;
        event.preventDefault();
        const index = controls.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? controls.length - 1
              : (index + direction + controls.length) % controls.length;
        controls[next]?.focus();
      }}
    >
      {sources.length ? (
        <div className="keeco-composer-add-sources">{sources.map(option)}</div>
      ) : null}
      {modes.length ? <div className="keeco-composer-add-modes">{modes.map(option)}</div> : null}
    </div>
  );
}
