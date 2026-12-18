import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Menu } from '@keeco/components/basic';

export type CapabilityChoice = {
  key: string;
  label: string;
  icon: ReactNode;
  note?: string;
  onClick?: (() => void) | undefined;
};

export function CapabilityChoiceMenu({
  title,
  choices,
  busy,
  trailingIcon,
  onChoose
}: {
  title: string;
  choices: CapabilityChoice[];
  busy?: boolean;
  trailingIcon?: ReactNode;
  onChoose(choice: CapabilityChoice): void;
}) {
  return (
    <Menu
      selectable={false}
      className="keeco-choice-menu"
      aria-label={title}
      items={choices.map((choice) => ({
        key: choice.key,
        disabled: busy || !choice.onClick,
        'aria-label': choice.label,
        onClick: () => onChoose(choice),
        label: (
          <span className="capability-add-option">
            {choice.icon}
            <span>{choice.label}</span>
            <small aria-hidden>{choice.note}</small>
            {trailingIcon ?? <ChevronRight size={15} aria-hidden />}
          </span>
        )
      }))}
    />
  );
}
